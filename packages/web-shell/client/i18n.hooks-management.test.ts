/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { getTranslator } from './i18n';
import { SIMPLIFIED_ONLY_GLYPHS } from './test/zh-tw-glyphs';
import * as workspaceHooksStub from './components/dialogs/workspace-hooks-messages.transcript-stub';
import * as workspaceHooksReal from './components/dialogs/workspace-hooks-messages';
import { WORKSPACE_HOOKS_MESSAGES_EN } from './components/dialogs/workspace-hooks-messages';

describe('hooks management catalog parity', () => {
  // Compare the packs' OWN key sets: getTranslator's English fallback would
  // let EN satisfy an assertion meant to prove a locale defines the key.
  it('defines every hooks-management key in each locale pack directly', () => {
    const enKeys = Object.keys(WORKSPACE_HOOKS_MESSAGES_EN).sort();
    expect(enKeys.length).toBeGreaterThan(30);
    for (const [name, pack] of [
      ['ZH', workspaceHooksReal.WORKSPACE_HOOKS_MESSAGES_ZH],
      ['ZH_TW', workspaceHooksReal.WORKSPACE_HOOKS_MESSAGES_ZH_TW],
      ['RU', workspaceHooksReal.WORKSPACE_HOOKS_MESSAGES_RU],
      ['AR', workspaceHooksReal.WORKSPACE_HOOKS_MESSAGES_AR],
      ['JA', workspaceHooksReal.WORKSPACE_HOOKS_MESSAGES_JA],
    ] as const) {
      expect(`${name}:${Object.keys(pack).sort().join(',')}`).toBe(
        `${name}:${enKeys.join(',')}`,
      );
    }
  });

  it('keeps one empty transcript stub per real catalog export', () => {
    expect(Object.keys(workspaceHooksStub).sort()).toEqual(
      Object.keys(workspaceHooksReal).sort(),
    );
    for (const value of Object.values(workspaceHooksStub)) {
      expect(value).toEqual({});
    }
  });

  it('resolves every key through the shipped catalogs and keeps zh-TW traditional', () => {
    const vars = { count: 3, broken: 2, scope: 'User' };
    for (const key of [
      ...Object.keys(WORKSPACE_HOOKS_MESSAGES_EN),
      'sidebar.overview.hooksBroken',
      'hooks.source.project',
      'hooks.source.user',
    ]) {
      const en = getTranslator('en')(key, vars);
      expect(en).not.toBe(key);
      for (const language of ['zh-CN', 'zh-TW', 'ru', 'ar', 'ja'] as const) {
        const translated = getTranslator(language)(key, vars);
        expect(translated).not.toBe(key);
        if (language === 'ar') expect(translated).toMatch(/\p{Script=Arabic}/u);
        if (key.startsWith('hooks.source.')) expect(translated).not.toBe(en);
        if (language === 'zh-TW') {
          expect(`${key}: ${translated}`).not.toMatch(SIMPLIFIED_ONLY_GLYPHS);
        }
      }
    }
  });
});

describe('hooks management locale behavior', () => {
  it('agrees the Russian predicate with the hook count', () => {
    const t = getTranslator('ru');
    expect(t('workspaceHooks.brokenBanner', { count: 1 })).toContain(
      '1 хук сломан ',
    );
    expect(t('workspaceHooks.brokenBanner', { count: 2 })).toContain(
      '2 хука сломаны ',
    );
    expect(t('workspaceHooks.brokenBanner', { count: 5 })).toContain(
      '5 хуков сломано ',
    );
  });

  it('explains hooks.disabled persistence in every locale', () => {
    for (const language of [
      'en',
      'zh-CN',
      'zh-TW',
      'ru',
      'ar',
      'ja',
    ] as const) {
      const t = getTranslator(language);
      expect(t('workspaceHooks.reinjectNote')).toContain('hooks.disabled');
      expect(t('workspaceHooks.disabledByKey')).not.toContain('not yet');
    }
  });
});
