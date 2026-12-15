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
import * as realMessages from './context-inspector-messages';
import * as stubMessages from './context-inspector-messages.transcript-stub';

const SAMPLE_VARS: Record<string, string | number> = {
  time: '12:34:56',
  name: 'alpha-skill',
  level: 'project',
  tokens: '1.2k',
  value: '"utf8"',
  values: 'a, b',
  server: 'docs',
  mode: 'legacy',
  count: 3,
};

describe('context-inspector-messages catalog parity', () => {
  it('defines every key across all five locales with distinct translations', () => {
    const enKeys = Object.keys(
      realMessages.CONTEXT_INSPECTOR_MESSAGES_EN,
    ).sort();
    expect(enKeys.length).toBeGreaterThan(30);
    const enTranslator = getTranslator('en');

    const packs = [
      ['EN', realMessages.CONTEXT_INSPECTOR_MESSAGES_EN],
      ['ZH', realMessages.CONTEXT_INSPECTOR_MESSAGES_ZH],
      ['ZH_TW', realMessages.CONTEXT_INSPECTOR_MESSAGES_ZH_TW],
      ['RU', realMessages.CONTEXT_INSPECTOR_MESSAGES_RU],
      ['AR', realMessages.CONTEXT_INSPECTOR_MESSAGES_AR],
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
      // Also verify the two grouped skill labels exist across all 5 locales.
      expect(t('contextUsage.skillsLoadedGroup')).not.toBe(
        'contextUsage.skillsLoadedGroup',
      );
      expect(t('contextUsage.skillsDescriptionGroup')).not.toBe(
        'contextUsage.skillsDescriptionGroup',
      );
    }
  });

  it('keeps zh-TW free of Simplified-only glyphs and keeps transcript stub empty', () => {
    for (const [key, entry] of Object.entries(
      realMessages.CONTEXT_INSPECTOR_MESSAGES_ZH_TW,
    )) {
      const rendered = typeof entry === 'function' ? entry(SAMPLE_VARS) : entry;
      expect(
        SIMPLIFIED_ONLY_GLYPHS.test(rendered),
        `Simplified glyph found in zh-TW key ${key}: ${rendered}`,
      ).toBe(false);
    }

    const zhTw = getTranslator('zh-TW');
    for (const key of [
      'contextUsage.skillsLoadedGroup',
      'contextUsage.skillsDescriptionGroup',
    ]) {
      expect(SIMPLIFIED_ONLY_GLYPHS.test(zhTw(key))).toBe(false);
    }

    expect(Object.keys(stubMessages).sort()).toEqual(
      Object.keys(realMessages).sort(),
    );
    for (const value of Object.values(stubMessages)) {
      expect(value).toEqual({});
    }
  });

  it('wires context-inspector-messages and live details through TRANSCRIPT_STUBS to existing stubs', () => {
    const root = fileURLToPath(new URL('../../../', import.meta.url));
    const pairs: Array<[string, string]> = [
      [
        'client/components/artifacts/context-inspector-messages.ts',
        'client/components/artifacts/context-inspector-messages.transcript-stub.ts',
      ],
      [
        'client/components/messages/ContextUsageInspectorDetails.tsx',
        'client/components/messages/ContextUsageInspectorDetails.transcript-stub.tsx',
      ],
    ];
    for (const [source, stub] of pairs) {
      const sourceAbs = normalizePath(resolve(root, source));
      const stubAbs = normalizePath(resolve(root, stub));
      expect(TRANSCRIPT_STUBS.get(sourceAbs)).toBe(stubAbs);
      expect(existsSync(stubAbs), `${stub} should exist`).toBe(true);
    }
  });
});
