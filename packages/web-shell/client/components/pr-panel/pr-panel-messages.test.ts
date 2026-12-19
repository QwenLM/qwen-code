/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { SIMPLIFIED_ONLY_GLYPHS } from '../../test/zh-tw-glyphs';
import * as realMessages from './pr-panel-messages';
import * as stubMessages from './pr-panel-messages.transcript-stub';

const SAMPLE_VARS: Record<string, string | number> = {
  number: 42,
  count: 3,
  name: 'Sandbox Verifier',
  path: 'src/index.ts',
  author: 'octocat',
  passing: 5,
  failing: 2,
  pending: 1,
};

function evalEntry(
  entry: string | ((vars?: Record<string, string | number>) => string),
  vars: Record<string, string | number> = SAMPLE_VARS,
): string {
  return typeof entry === 'function' ? entry(vars) : entry;
}

describe('pr-panel-messages i18n pack', () => {
  it('defines identical keys across all 5 locales and translates every entry', () => {
    const enKeys = Object.keys(realMessages.PR_PANEL_MESSAGES_EN).sort();
    expect(enKeys.length).toBeGreaterThan(0);

    const locales = [
      ['ZH', realMessages.PR_PANEL_MESSAGES_ZH],
      ['ZH_TW', realMessages.PR_PANEL_MESSAGES_ZH_TW],
      ['RU', realMessages.PR_PANEL_MESSAGES_RU],
      ['AR', realMessages.PR_PANEL_MESSAGES_AR],
    ] as const;

    for (const [label, pack] of locales) {
      expect(Object.keys(pack).sort(), `${label} key parity`).toEqual(enKeys);
      for (const key of enKeys) {
        const en = evalEntry(realMessages.PR_PANEL_MESSAGES_EN[key]!);
        const translated = evalEntry(pack[key]!);
        expect(translated.trim().length, `${label} ${key}`).toBeGreaterThan(0);
        expect(translated, `${label} ${key} untranslated`).not.toBe(en);
      }
    }
  });

  it('uses Traditional Chinese glyphs without Simplified leakage in zh-TW', () => {
    for (const [key, entry] of Object.entries(
      realMessages.PR_PANEL_MESSAGES_ZH_TW,
    )) {
      const value = evalEntry(entry);
      expect(value, `zh-TW ${key}`).not.toMatch(SIMPLIFIED_ONLY_GLYPHS);
    }
  });

  it('keeps the transcript stub exports aligned and registered in vite.lib.config.ts', () => {
    expect(Object.keys(stubMessages).sort()).toEqual(
      Object.keys(realMessages).sort(),
    );
    for (const value of Object.values(stubMessages)) {
      expect(value).toEqual({});
    }
    const configPath = resolve(
      dirname(fileURLToPath(import.meta.url)),
      '../../../vite.lib.config.ts',
    );
    const configText = readFileSync(configPath, 'utf8');
    expect(configText).toContain(
      './client/components/pr-panel/pr-panel-messages.ts',
    );
    expect(configText).toContain(
      './client/components/pr-panel/pr-panel-messages.transcript-stub.ts',
    );
  });
});
