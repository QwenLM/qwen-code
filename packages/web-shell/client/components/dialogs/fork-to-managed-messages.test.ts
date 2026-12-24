/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { getTranslator } from '../../i18n.js';
import { ZH } from '../../i18n-zh-cn.js';
import { ZH_TW } from '../../i18n-zh-tw.js';
import { RU } from '../../i18n-ru.js';
import { AR } from '../../i18n-ar.js';
import { JA } from '../../i18n-ja.js';
import * as forkReal from './fork-to-managed-messages.js';
import {
  DAEMON_OPS_MESSAGES_AR,
  DAEMON_OPS_MESSAGES_EN,
  DAEMON_OPS_MESSAGES_JA,
  DAEMON_OPS_MESSAGES_RU,
  DAEMON_OPS_MESSAGES_ZH,
  DAEMON_OPS_MESSAGES_ZH_TW,
} from './daemon-ops-messages.js';

describe('fork-to-managed-messages catalog parity', () => {
  it('is spread into the already-stubbed interactive daemon-ops dialog catalog for every locale', () => {
    const pairs: Array<
      [string, Record<string, unknown>, Record<string, unknown>]
    > = [
      ['EN', forkReal.FORK_TO_MANAGED_MESSAGES_EN, DAEMON_OPS_MESSAGES_EN],
      ['ZH', forkReal.FORK_TO_MANAGED_MESSAGES_ZH, DAEMON_OPS_MESSAGES_ZH],
      [
        'ZH_TW',
        forkReal.FORK_TO_MANAGED_MESSAGES_ZH_TW,
        DAEMON_OPS_MESSAGES_ZH_TW,
      ],
      ['RU', forkReal.FORK_TO_MANAGED_MESSAGES_RU, DAEMON_OPS_MESSAGES_RU],
      ['AR', forkReal.FORK_TO_MANAGED_MESSAGES_AR, DAEMON_OPS_MESSAGES_AR],
      ['JA', forkReal.FORK_TO_MANAGED_MESSAGES_JA, DAEMON_OPS_MESSAGES_JA],
    ];
    for (const [name, forkCatalog, daemonOpsCatalog] of pairs) {
      for (const [key, value] of Object.entries(forkCatalog)) {
        expect(
          daemonOpsCatalog[key],
          `${name} daemon-ops catalog missing ${key}`,
        ).toBe(value);
      }
    }
  });

  it('every locale catalog defines the exact same key set with non-empty values', () => {
    const enKeys = Object.keys(forkReal.FORK_TO_MANAGED_MESSAGES_EN).sort();
    expect(enKeys.length).toBeGreaterThan(20);

    const locales: Array<
      [
        string,
        Record<
          string,
          string | ((vars?: Record<string, string | number>) => string)
        >,
      ]
    > = [
      ['EN', forkReal.FORK_TO_MANAGED_MESSAGES_EN],
      ['ZH', forkReal.FORK_TO_MANAGED_MESSAGES_ZH],
      ['ZH_TW', forkReal.FORK_TO_MANAGED_MESSAGES_ZH_TW],
      ['RU', forkReal.FORK_TO_MANAGED_MESSAGES_RU],
      ['AR', forkReal.FORK_TO_MANAGED_MESSAGES_AR],
      ['JA', forkReal.FORK_TO_MANAGED_MESSAGES_JA],
    ];

    const sampleVars = {
      used: '4.2 KiB',
      limit: '32 KiB',
      included: 6,
      total: 12,
      count: 3,
    };

    for (const [name, catalog] of locales) {
      expect(Object.keys(catalog).sort(), `${name} keys`).toEqual(enKeys);
      for (const key of enKeys) {
        const entry = catalog[key];
        const rendered =
          typeof entry === 'function' ? entry(sampleVars) : entry;
        expect(typeof rendered, `${name}.${key}`).toBe('string');
        expect(
          rendered.trim().length,
          `${name}.${key} non-empty`,
        ).toBeGreaterThan(0);
        expect(rendered, `${name}.${key} no undefined`).not.toContain(
          'undefined',
        );
      }
    }
  });

  it('wires every fork-to-managed key into all five WebShell catalogs', () => {
    const enKeys = Object.keys(forkReal.FORK_TO_MANAGED_MESSAGES_EN);
    const tEn = getTranslator('en');
    for (const key of enKeys) {
      expect(
        tEn(key, {
          used: '1 KiB',
          limit: '32 KiB',
          included: 1,
          total: 2,
          count: 1,
        }),
        `EN missing ${key}`,
      ).not.toBe(key);
    }
    const merged: Array<[string, Record<string, unknown>]> = [
      ['ZH', ZH],
      ['ZH_TW', ZH_TW],
      ['RU', RU],
      ['AR', AR],
      ['JA', JA],
    ];
    for (const [name, catalog] of merged) {
      for (const key of enKeys) {
        expect(key in catalog, `${name} missing ${key}`).toBe(true);
      }
    }
  });
});
