/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { normalizePath } from 'vite';
import { describe, expect, it } from 'vitest';
import { getTranslator, WEB_SHELL_LANGUAGES } from '../../i18n';
import { SIMPLIFIED_ONLY_GLYPHS } from '../../test/zh-tw-glyphs';
import { TRANSCRIPT_STUBS } from '../../../vite.lib.config';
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
  shown: 5,
};

describe('task-observability-messages catalog parity', () => {
  it('defines every key across all five locales with distinct translations', () => {
    const enKeys = Object.keys(
      realMessages.TASK_OBSERVABILITY_MESSAGES_EN,
    ).sort();
    expect(enKeys.length).toBeGreaterThan(20);
    const enTranslator = getTranslator('en');

    const packs = [
      ['EN', realMessages.TASK_OBSERVABILITY_MESSAGES_EN],
      ['ZH', realMessages.TASK_OBSERVABILITY_MESSAGES_ZH],
      ['ZH_TW', realMessages.TASK_OBSERVABILITY_MESSAGES_ZH_TW],
      ['RU', realMessages.TASK_OBSERVABILITY_MESSAGES_RU],
      ['AR', realMessages.TASK_OBSERVABILITY_MESSAGES_AR],
      ['JA', realMessages.TASK_OBSERVABILITY_MESSAGES_JA],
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
        const enRendered = enTranslator(key, SAMPLE_VARS);
        if (lang !== 'en' && /[A-Za-z]/.test(enRendered)) {
          expect(
            rendered,
            `${lang}:${key} must translate away from EN`,
          ).not.toBe(enRendered);
        }
      }
    }
  });

  it('uses Arabic CLDR plural forms for counted event and line nouns', () => {
    const ar = getTranslator('ar');
    expect(ar('tasks.obs.monitorEventsCount', { count: 1 })).toContain(
      'حدث واحد',
    );
    expect(ar('tasks.obs.monitorEventsCount', { count: 2 })).toContain('حدثان');
    expect(ar('tasks.obs.monitorEventsCount', { count: 5 })).toContain('أحداث');
    expect(ar('tasks.obs.monitorEventsCount', { count: 11 })).toContain(
      'حدثاً',
    );
    expect(ar('tasks.obs.filterMatches', { matched: 1, total: 1 })).toContain(
      'سطر واحد',
    );
    expect(ar('tasks.obs.filterMatches', { matched: 1, total: 2 })).toContain(
      'سطران',
    );
    expect(
      ar('tasks.obs.monitorEventsFilterMatches', { matched: 1, total: 11 }),
    ).toContain('حدثاً');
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

  it('wires task detail modules through TRANSCRIPT_STUBS to existing stub files', () => {
    const pairs: Array<[string, string]> = [
      [
        './client/components/tasks/task-observability-messages.ts',
        './client/components/tasks/task-observability-messages.transcript-stub.ts',
      ],
      [
        './client/components/tasks/ShellTaskDetail.tsx',
        './client/components/tasks/ShellTaskDetail.transcript-stub.tsx',
      ],
      [
        './client/components/tasks/MonitorTaskDetail.tsx',
        './client/components/tasks/MonitorTaskDetail.transcript-stub.tsx',
      ],
    ];
    const root = fileURLToPath(new URL('../../../', import.meta.url));
    for (const [source, stub] of pairs) {
      const sourceAbs = normalizePath(resolve(root, source.slice(2)));
      const stubAbs = normalizePath(resolve(root, stub.slice(2)));
      expect(TRANSCRIPT_STUBS.get(sourceAbs)).toBe(stubAbs);
      expect(existsSync(stubAbs), `${stub} should exist`).toBe(true);
    }
  });
});
