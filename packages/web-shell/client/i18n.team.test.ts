/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { getTranslator } from './i18n';
import { SIMPLIFIED_ONLY_GLYPHS } from './test/zh-tw-glyphs';
import { TEAM_PANEL_MESSAGES_EN } from './components/team/team-messages';
import { getTeamCopy, type TeamCopy } from './components/team/team-copy';

describe('agent team panel i18n catalog parity', () => {
  it('localizes every team.* key across all shipped Web Shell locales', () => {
    const keys = Object.keys(TEAM_PANEL_MESSAGES_EN);
    expect(keys.length).toBeGreaterThan(20);
    const vars = {
      completed: 2,
      total: 4,
      count: 3,
      ids: '#1, #2',
      time: 'just now',
    };
    for (const key of keys) {
      const en = getTranslator('en')(key, vars);
      expect(en).not.toBe(key);
      for (const language of ['zh-CN', 'zh-TW', 'ja', 'ru', 'ar'] as const) {
        const translated = getTranslator(language)(key, vars);
        expect(translated).not.toBe(key);
        expect(translated).not.toBe(en);
        if (language === 'zh-TW') {
          expect(`${key}: ${translated}`).not.toMatch(SIMPLIFIED_ONLY_GLYPHS);
        }
      }
    }
  });
});

function flatten(copy: TeamCopy) {
  const strings: Record<string, string> = {};
  for (const [section, labels] of Object.entries(copy)) {
    for (const [key, value] of Object.entries(labels)) {
      strings[`${section}.${key}`] =
        typeof value === 'function'
          ? (value as (name: string, workspace: string) => string)(
              'alice',
              'sample',
            )
          : (value as string);
    }
  }
  return strings;
}

describe('team account copy catalog parity', () => {
  it('translates every gate key across all shipped Web Shell locales', () => {
    const en = flatten(getTeamCopy('en'));
    expect(Object.keys(en).length).toBeGreaterThan(60);
    for (const key of [
      'sessions.chatHint',
      'sessions.modelLabel',
      'sessions.messageLabel',
      'sessions.cancelled',
      'sessions.cancelConflict',
      'sessions.refreshSession',
      'sessions.send',
      'models.heading',
      'models.saved',
      'models.legacyFixed',
      'models.emptyCatalog',
      'usage.teamHeading',
      'usage.myHeading',
      'usage.knownTokens',
      'usage.unknownUsage',
      'usage.monthlyBudget',
      'usage.limitReached',
      'usage.rowScope',
      'usage.budgetHint',
      'usage.removeBudget',
    ]) {
      expect(en[key]).toBeTruthy();
    }
    for (const language of ['zh-CN', 'zh-TW', 'ja', 'ru', 'ar'] as const) {
      const localized = flatten(getTeamCopy(language));
      expect(Object.keys(localized).sort()).toEqual(Object.keys(en).sort());
      for (const [key, value] of Object.entries(en)) {
        const translated = localized[key]!;
        expect(translated).toBeTruthy();
        expect(translated).not.toBe(value);
        if (language === 'zh-TW') {
          expect(`${key}: ${translated}`).not.toMatch(SIMPLIFIED_ONLY_GLYPHS);
        }
      }
    }
  });
});
