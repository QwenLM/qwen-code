/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { getTranslator } from '../../i18n';
import { ZH } from '../../i18n-zh-cn';
import { ZH_TW } from '../../i18n-zh-tw';
import { RU } from '../../i18n-ru';
import { AR } from '../../i18n-ar';
import { JA } from '../../i18n-ja';
import { SIMPLIFIED_ONLY_GLYPHS } from '../../test/zh-tw-glyphs';
import * as realCatalog from './managed-local-ops-messages';
import * as stubCatalog from './managed-local-ops-messages.transcript-stub';

const CONFIG_PATH = fileURLToPath(
  new URL('../../../vite.lib.config.ts', import.meta.url),
);
const MODULE = './client/components/managed/managed-local-ops-messages.ts';
const STUB =
  './client/components/managed/managed-local-ops-messages.transcript-stub.ts';

const EN_KEYS = Object.keys(realCatalog.MANAGED_LOCAL_OPS_MESSAGES_EN).sort();

describe('managed-local-ops i18n catalog parity & transcript stub', () => {
  it('defines every key across all five locale packs and spreads them into the catalogs', () => {
    expect(EN_KEYS.length).toBeGreaterThan(20);

    for (const [name, pack] of [
      ['ZH', realCatalog.MANAGED_LOCAL_OPS_MESSAGES_ZH],
      ['ZH_TW', realCatalog.MANAGED_LOCAL_OPS_MESSAGES_ZH_TW],
      ['RU', realCatalog.MANAGED_LOCAL_OPS_MESSAGES_RU],
      ['AR', realCatalog.MANAGED_LOCAL_OPS_MESSAGES_AR],
      ['JA', realCatalog.MANAGED_LOCAL_OPS_MESSAGES_JA],
    ] as const) {
      expect(`${name}:${Object.keys(pack).sort().join(',')}`).toBe(
        `${name}:${EN_KEYS.join(',')}`,
      );
    }

    for (const [name, catalog] of [
      ['ZH', ZH],
      ['ZH_TW', ZH_TW],
      ['RU', RU],
      ['AR', AR],
      ['JA', JA],
    ] as const) {
      for (const key of EN_KEYS) {
        expect(`${name}:${key}:${Object.hasOwn(catalog, key)}`).toBe(
          `${name}:${key}:true`,
        );
      }
    }
  });

  it('translates every non-invariant key away from English, preserves placeholders, and keeps zh-TW strictly traditional', () => {
    const varsA = {
      ms: 883,
      pid: 864201,
      free: '911 GiB',
      total: 907,
      percent: 61.7,
      alive: 711,
      ready: 733,
      stale: 757,
      retired: 787,
      seconds: 617,
      remaining: 641,
      workers: 709,
      lines: 503,
      size: '947 KiB',
      count: 421,
      version: 'v0.35.1',
    };
    const varsB = {
      ms: 887,
      pid: 864203,
      free: '929 GiB',
      total: 919,
      percent: 67.9,
      alive: 811,
      ready: 833,
      stale: 857,
      retired: 887,
      seconds: 631,
      remaining: 653,
      workers: 719,
      lines: 509,
      size: '953 KiB',
      count: 431,
      version: 'v0.36.0',
    };
    const paramNames = [
      'ms',
      'pid',
      'free',
      'total',
      'percent',
      'alive',
      'ready',
      'stale',
      'retired',
      'seconds',
      'remaining',
      'workers',
      'lines',
      'size',
      'count',
      'version',
    ] as const;
    // Only `zh-CN` intentionally shares the untranslated Harness product name.
    const invariantByLocale = new Set(['zh-CN:managedLocalOps.harness.title']);

    let interpolatedKeyCount = 0;

    for (const key of EN_KEYS) {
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
        if (!invariantByLocale.has(`${language}:${key}`)) {
          expect(translatedA, `${language}:${key}`).not.toBe(enA);
        }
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

    expect(interpolatedKeyCount).toBeGreaterThanOrEqual(11);
  });

  it('keeps one empty transcript stub per real export and registers it in vite.lib.config.ts', () => {
    expect(Object.keys(stubCatalog).sort()).toEqual(
      Object.keys(realCatalog).sort(),
    );
    for (const value of Object.values(stubCatalog)) {
      expect(value).toEqual({});
    }
    const configSource = readFileSync(CONFIG_PATH, 'utf8').replace(
      /^\s*\/\/.*$/gm,
      '',
    );
    expect(configSource).toContain(`'${MODULE}'`);
    expect(configSource).toContain(`'${STUB}'`);
  });
});
