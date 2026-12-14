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
import { SIMPLIFIED_ONLY_GLYPHS } from '../../test/zh-tw-glyphs';
import * as realCatalog from './managed-local-ops-messages';
import * as stubCatalog from './managed-local-ops-messages.transcript-stub';

const CONFIG_PATH = fileURLToPath(
  new URL('../../../vite.lib.config.ts', import.meta.url),
);
const MODULE = './client/components/managed/managed-local-ops-messages.ts';
const STUB =
  './client/components/managed/managed-local-ops-messages.transcript-stub.ts';

describe('managed-local-ops i18n catalog parity & transcript stub', () => {
  it('defines every key across all five locale packs and spreads them into the catalogs', () => {
    const enKeys = Object.keys(
      realCatalog.MANAGED_LOCAL_OPS_MESSAGES_EN,
    ).sort();
    expect(enKeys.length).toBeGreaterThan(20);

    for (const [name, pack] of [
      ['ZH', realCatalog.MANAGED_LOCAL_OPS_MESSAGES_ZH],
      ['ZH_TW', realCatalog.MANAGED_LOCAL_OPS_MESSAGES_ZH_TW],
      ['RU', realCatalog.MANAGED_LOCAL_OPS_MESSAGES_RU],
      ['AR', realCatalog.MANAGED_LOCAL_OPS_MESSAGES_AR],
    ] as const) {
      expect(`${name}:${Object.keys(pack).sort().join(',')}`).toBe(
        `${name}:${enKeys.join(',')}`,
      );
    }

    for (const [name, catalog] of [
      ['ZH', ZH],
      ['ZH_TW', ZH_TW],
      ['RU', RU],
      ['AR', AR],
    ] as const) {
      for (const key of enKeys) {
        expect(`${name}:${key}:${Object.hasOwn(catalog, key)}`).toBe(
          `${name}:${key}:true`,
        );
      }
    }
  });

  it('translates every non-invariant key away from English and keeps zh-TW strictly traditional', () => {
    const vars = {
      ms: 14,
      pid: 4242,
      free: '42 GiB',
      total: '100 GiB',
      percent: 58,
      alive: 2,
      ready: 2,
      stale: 1,
      retired: 1,
      seconds: 60,
      remaining: 35,
      workers: 2,
      lines: 20,
      size: '12 KiB',
      count: 3,
    };
    const invariant = new Set([
      'managedLocalOps.java.title',
      'managedLocalOps.harness.title',
    ]);
    for (const key of Object.keys(realCatalog.MANAGED_LOCAL_OPS_MESSAGES_EN)) {
      const en = getTranslator('en')(key, vars);
      expect(en).not.toBe(key);
      for (const language of ['zh-CN', 'zh-TW', 'ru', 'ar'] as const) {
        const translated = getTranslator(language)(key, vars);
        expect(translated).not.toBe(key);
        if (!invariant.has(key)) {
          expect(`${language}:${key}:${translated}`).not.toBe(
            `${language}:${key}:${en}`,
          );
        }
        if (language === 'zh-TW') {
          expect(`${key}: ${translated}`).not.toMatch(SIMPLIFIED_ONLY_GLYPHS);
        }
      }
    }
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
