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
import * as realMessages from './context-composition-messages';
import * as stubMessages from './context-composition-messages.transcript-stub';

const SAMPLE_VARS: Record<string, string | number> = {
  tokens: '12.4k',
  internal: 3,
  thoughts: 1,
  secrets: 2,
  count: 4,
  name: 'Concise',
  names: 'github, docs',
  before: '140.0k',
  after: '18.0k',
  shown: 100,
  total: 120,
  omitted: 20,
  num: 2,
  user: '400',
  assistant: '800',
  tools: '1.2k',
};

describe('context-composition-messages catalog parity', () => {
  it('defines every key under contextComposition.* across all five locales with distinct translations', () => {
    const enKeys = Object.keys(
      realMessages.CONTEXT_COMPOSITION_MESSAGES_EN,
    ).sort();
    expect(enKeys.length).toBeGreaterThan(30);
    for (const key of enKeys) {
      expect(key.startsWith('contextComposition.')).toBe(true);
    }

    const enTranslator = getTranslator('en');
    const packs = [
      ['EN', realMessages.CONTEXT_COMPOSITION_MESSAGES_EN],
      ['ZH', realMessages.CONTEXT_COMPOSITION_MESSAGES_ZH],
      ['ZH_TW', realMessages.CONTEXT_COMPOSITION_MESSAGES_ZH_TW],
      ['RU', realMessages.CONTEXT_COMPOSITION_MESSAGES_RU],
      ['AR', realMessages.CONTEXT_COMPOSITION_MESSAGES_AR],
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

  it('keeps zh-TW free of Simplified-only glyphs and keeps transcript stub empty', () => {
    for (const [key, entry] of Object.entries(
      realMessages.CONTEXT_COMPOSITION_MESSAGES_ZH_TW,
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

  it('wires context-composition-messages through TRANSCRIPT_STUBS to an existing stub file', () => {
    const root = fileURLToPath(new URL('../../../', import.meta.url));
    const sourceAbs = normalizePath(
      resolve(
        root,
        'client/components/artifacts/context-composition-messages.ts',
      ),
    );
    const stubAbs = normalizePath(
      resolve(
        root,
        'client/components/artifacts/context-composition-messages.transcript-stub.ts',
      ),
    );
    expect(TRANSCRIPT_STUBS.get(sourceAbs)).toBe(stubAbs);
    expect(existsSync(stubAbs)).toBe(true);
  });
});
