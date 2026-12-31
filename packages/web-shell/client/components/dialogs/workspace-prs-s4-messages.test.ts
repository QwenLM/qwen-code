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
import * as realMessages from './workspace-prs-s4-messages';
import * as stubMessages from './workspace-prs-s4-messages.transcript-stub';

const SAMPLE_VARS: Record<string, string | number> = {
  number: 42,
  count: 3,
  additions: 120,
  deletions: 14,
  files: 5,
  sha: 'abcdef1',
  logins: '@alice, @bob',
  label: 'bug',
  failing: 1,
  pending: 2,
  passing: 8,
};

function evalEntry(
  entry: string | ((vars?: Record<string, string | number>) => string),
  vars: Record<string, string | number> = SAMPLE_VARS,
): string {
  return typeof entry === 'function' ? entry(vars) : entry;
}

describe('workspace-prs-s4-messages i18n pack', () => {
  it('defines identical keys across all 5 locales and translates every entry', () => {
    const enKeys = Object.keys(
      realMessages.WORKSPACE_PRS_S4_MESSAGES_EN,
    ).sort();
    expect(enKeys.length).toBeGreaterThan(0);

    const locales = [
      ['ZH', realMessages.WORKSPACE_PRS_S4_MESSAGES_ZH],
      ['ZH_TW', realMessages.WORKSPACE_PRS_S4_MESSAGES_ZH_TW],
      ['RU', realMessages.WORKSPACE_PRS_S4_MESSAGES_RU],
      ['AR', realMessages.WORKSPACE_PRS_S4_MESSAGES_AR],
      ['JA', realMessages.WORKSPACE_PRS_S4_MESSAGES_JA],
    ] as const;

    for (const [label, pack] of locales) {
      expect(Object.keys(pack).sort(), `${label} key parity`).toEqual(enKeys);
      for (const key of enKeys) {
        const en = evalEntry(realMessages.WORKSPACE_PRS_S4_MESSAGES_EN[key]!);
        const translated = evalEntry(pack[key]!);
        expect(translated.trim().length, `${label} ${key}`).toBeGreaterThan(0);
        expect(translated, `${label} ${key} untranslated`).not.toBe(en);
      }
    }
  });

  it('uses Traditional Chinese glyphs without Simplified leakage in zh-TW', () => {
    for (const [key, entry] of Object.entries(
      realMessages.WORKSPACE_PRS_S4_MESSAGES_ZH_TW,
    )) {
      const value = evalEntry(entry);
      expect(value, `zh-TW ${key}`).not.toMatch(SIMPLIFIED_ONLY_GLYPHS);
    }
  });

  it('keeps the transcript stub exports aligned and registered in vite.lib.config.ts', () => {
    expect(Object.keys(stubMessages).sort()).toEqual(
      Object.keys(realMessages).sort(),
    );
    const configPath = resolve(
      dirname(fileURLToPath(import.meta.url)),
      '../../../vite.lib.config.ts',
    );
    const configText = readFileSync(configPath, 'utf8');
    expect(configText).toContain(
      './client/components/dialogs/workspace-prs-s4-messages.ts',
    );
    expect(configText).toContain(
      './client/components/dialogs/workspace-prs-s4-messages.transcript-stub.ts',
    );
  });
});
