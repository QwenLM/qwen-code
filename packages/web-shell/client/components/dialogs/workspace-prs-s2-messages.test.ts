/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { getTranslator, type WebShellLanguage } from '../../i18n';
import { SIMPLIFIED_ONLY_GLYPHS } from '../../test/zh-tw-glyphs';
import * as realModule from './workspace-prs-s2-messages';
import * as stubModule from './workspace-prs-s2-messages.transcript-stub';

const SAMPLE_VARS: Record<string, string | number> = {
  count: 30,
  limit: 60,
  visible: 5,
  total: 30,
  state: 'open',
  base: 'feat/base',
  label: 'session-1',
  number: 42,
};

const LANGUAGES: readonly WebShellLanguage[] = [
  'en',
  'zh-CN',
  'zh-TW',
  'ru',
  'ar',
  'ja',
];

const IDENTICAL_TO_EN_ALLOWED = new Set<string>([
  'workspacePrsS2.linkedSessionExtra',
]);

describe('workspace-prs-s2-messages', () => {
  it('defines identical key sets across all 5 locales', () => {
    const enKeys = Object.keys(realModule.WORKSPACE_PRS_S2_MESSAGES_EN).sort();
    expect(enKeys.length).toBeGreaterThan(20);
    for (const [name, catalog] of [
      ['ZH', realModule.WORKSPACE_PRS_S2_MESSAGES_ZH],
      ['ZH_TW', realModule.WORKSPACE_PRS_S2_MESSAGES_ZH_TW],
      ['RU', realModule.WORKSPACE_PRS_S2_MESSAGES_RU],
      ['AR', realModule.WORKSPACE_PRS_S2_MESSAGES_AR],
      ['JA', realModule.WORKSPACE_PRS_S2_MESSAGES_JA],
    ] as const) {
      expect(Object.keys(catalog).sort(), `${name} key parity`).toEqual(enKeys);
    }
  });

  it('translates every key across all 5 locales via getTranslator without falling back to EN or raw keys', () => {
    const enTranslator = getTranslator('en');
    const enKeys = Object.keys(realModule.WORKSPACE_PRS_S2_MESSAGES_EN);

    for (const lang of LANGUAGES) {
      const t = getTranslator(lang);
      for (const key of enKeys) {
        const rendered = t(key, SAMPLE_VARS);
        expect(rendered, `${lang}:${key}`).not.toBe(key);
        expect(
          rendered.trim().length,
          `${lang}:${key} non-empty`,
        ).toBeGreaterThan(0);
        if (lang !== 'en' && !IDENTICAL_TO_EN_ALLOWED.has(key)) {
          expect(rendered, `${lang}:${key} must be localized`).not.toBe(
            enTranslator(key, SAMPLE_VARS),
          );
        }
      }
    }
  });

  it('uses Traditional Chinese glyphs without Simplified-only characters in zh-TW', () => {
    const t = getTranslator('zh-TW');
    for (const key of Object.keys(realModule.WORKSPACE_PRS_S2_MESSAGES_ZH_TW)) {
      const rendered = t(key, SAMPLE_VARS);
      expect(
        SIMPLIFIED_ONLY_GLYPHS.test(rendered),
        `zh-TW:${key} simplified glyphs in "${rendered}"`,
      ).toBe(false);
    }
  });

  it('exports the exact same symbol names as empty objects in the transcript stub', () => {
    const realExports = Object.keys(realModule).sort();
    const stubExports = Object.keys(stubModule).sort();
    expect(stubExports).toEqual(realExports);
    for (const name of stubExports) {
      expect(
        (stubModule as Record<string, unknown>)[name],
        `stub ${name}`,
      ).toEqual({});
    }
  });
});
