/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { getTranslator, WEB_SHELL_LANGUAGES } from '../../i18n';
import { SIMPLIFIED_ONLY_GLYPHS } from '../../test/zh-tw-glyphs';
import {
  countFilteredCategoryItems,
  isSettingVisibleInScope,
  matchModelManagementFilter,
  matchesCodexDiagnosticsQuery,
  matchesLocalSettingQuery,
  matchesModelEntryQuery,
  matchesModelManagementKeyword,
  matchesSectionCardQuery,
  type SearchableModelEntry,
} from './settings-search';

it.each([
  'serve.newSessionModel',
  'serve.subSessionModel',
  'serve.newSessionEffort',
  'serve.subSessionEffort',
])('scopes %s across user and writable workspace settings', (key) => {
  const twoScope: Parameters<typeof isSettingVisibleInScope>[0] = {
    key,
    label: key,
    category: 'Model',
    type: 'enum',
    default: 'default',
    requiresRestart: false,
    values: { effective: 'default' },
    writableScopes: ['workspace', 'user'],
  };
  expect(isSettingVisibleInScope(twoScope, 'workspace', true)).toBe(true);
  expect(isSettingVisibleInScope(twoScope, 'workspace', false)).toBe(false);
  expect(isSettingVisibleInScope(twoScope, 'user', true)).toBe(true);
  expect(isSettingVisibleInScope(twoScope, 'user', false)).toBe(true);
  // Older daemons that only advertise workspace scope stay hidden in User tab.
  expect(
    isSettingVisibleInScope(
      { ...twoScope, writableScopes: ['workspace'] },
      'user',
      true,
    ),
  ).toBe(false);
  expect(
    isSettingVisibleInScope(
      { ...twoScope, writableScopes: [] },
      'workspace',
      true,
    ),
  ).toBe(false);
});

it('localizes all 4 session policy keys and options across all 5 locales without Simplified glyphs in zh-TW', () => {
  const en = getTranslator('en');
  const optionKey = (policy: string, option: string) =>
    `settings.option.${policy}.${option}`;
  const optionKeys = (policy: string, options: string) =>
    options.split(' ').map((option) => optionKey(policy, option));
  const keys = [
    ...'serve.newSessionModel serve.subSessionModel serve.newSessionEffort serve.subSessionEffort'
      .split(' ')
      .flatMap((key) => [
        `settings.label.${key}`,
        `settings.description.${key}`,
      ]),
    ...optionKeys('serve.newSessionModel', 'default last-used inherit'),
    ...optionKeys('serve.subSessionModel', 'default inherit'),
    ...optionKeys(
      'serve.newSessionEffort',
      'default last-used inherit lowest balanced highest none low medium high xhigh max',
    ),
    ...optionKeys(
      'serve.subSessionEffort',
      'default model-default inherit lowest balanced highest none low medium high xhigh max',
    ),
  ] as const;
  for (const lang of WEB_SHELL_LANGUAGES) {
    const translate = getTranslator(lang);
    for (const key of keys) {
      const text = translate(key);
      expect(text, `${lang}:${key}`).not.toBe(key);
      expect(text.trim().length, `${lang}:${key}`).toBeGreaterThan(0);
      if (lang !== 'en') {
        expect(text, `${lang}:${key} should be localized`).not.toBe(en(key));
      }
      if (lang === 'zh-TW') {
        expect(`${key}: ${text}`).not.toMatch(SIMPLIFIED_ONLY_GLYPHS);
      }
    }
  }
});

describe('matchesLocalSettingQuery', () => {
  it('matches read-aloud controls including speed and voice labels across locales', () => {
    const en = getTranslator('en');
    const zh = getTranslator('zh-CN');

    expect(matchesLocalSettingQuery('readAloud', 'speed', en)).toBe(true);
    expect(matchesLocalSettingQuery('readAloud', '语速', zh)).toBe(true);
    expect(matchesLocalSettingQuery('readAloud', 'voice', en)).toBe(true);
    expect(matchesLocalSettingQuery('readAloud', '语音', zh)).toBe(true);
    expect(matchesLocalSettingQuery('readAloud', 'auto', en)).toBe(true);
    expect(matchesLocalSettingQuery('readAloud', 'nonexistent-xyz', en)).toBe(
      false,
    );
  });

  it('matches the mobile brand name setting by label across locales', () => {
    const en = getTranslator('en');
    const zh = getTranslator('zh-CN');

    expect(matchesLocalSettingQuery('appearance', 'brand name', en)).toBe(true);
    expect(matchesLocalSettingQuery('appearance', 'mobile brand', en)).toBe(
      true,
    );
    expect(
      matchesLocalSettingQuery('appearance', 'mobile brand name', en),
    ).toBe(true);
    expect(
      matchesLocalSettingQuery('appearance', 'show brand name on mobile', en),
    ).toBe(true);
    expect(matchesLocalSettingQuery('appearance', 'mobilebrandname', en)).toBe(
      true,
    );
    expect(matchesLocalSettingQuery('appearance', 'sidebar logo', en)).toBe(
      true,
    );
    expect(matchesLocalSettingQuery('appearance', 'brand name', zh)).toBe(true);
    expect(matchesLocalSettingQuery('appearance', 'brand', zh)).toBe(true);
    expect(matchesLocalSettingQuery('appearance', '品牌名称', zh)).toBe(true);
    expect(
      matchesLocalSettingQuery('appearance', '移动端显示品牌名称', zh),
    ).toBe(true);
    expect(matchesLocalSettingQuery('appearance', '侧边栏', zh)).toBe(true);
    expect(matchesLocalSettingQuery('appearance', 'nonexistent-xyz', en)).toBe(
      false,
    );
    expect(
      matchesLocalSettingQuery('appearance', 'brand name', en, false),
    ).toBe(false);
    expect(matchesLocalSettingQuery('appearance', 'theme', en, false)).toBe(
      true,
    );
  });
});

describe('model-management search and filter matching', () => {
  const en = getTranslator('en');
  const zh = getTranslator('zh-CN');
  const entries: SearchableModelEntry[] = [
    {
      name: 'Claude Sonnet',
      modelId: 'claude-3-7-sonnet',
      host: 'api.anthropic.com',
      preferenceKey: 'anthropic/claude-3-7-sonnet',
    },
    {
      name: 'Qwen3 Coder',
      modelId: 'qwen3-coder-plus',
      host: 'dashscope.aliyuncs.com',
      preferenceKey: 'openai/qwen3-coder-plus',
    },
    {
      name: 'GPT-4o',
      modelId: 'gpt-4o',
      host: 'api.openai.com',
    },
  ];

  it('matches model-management card keywords across locales without mistaking model names for keywords', () => {
    for (const query of [
      'context window',
      'thinking',
      'provider',
      'add model',
      'builtin:model-management',
    ]) {
      expect(matchesModelManagementKeyword(query, en)).toBe(true);
      expect(matchesSectionCardQuery('model-management', query, en)).toBe(true);
    }
    for (const query of ['上下文窗口', '供应商', '思考', '添加模型']) {
      expect(matchesModelManagementKeyword(query, zh)).toBe(true);
    }
    for (const query of [
      'claude',
      'qwen3',
      'gpt-4o',
      'dashscope.aliyuncs.com',
    ]) {
      expect(matchesModelManagementKeyword(query, en)).toBe(false);
    }
  });

  it('matches individual model entries by name, modelId, or endpoint host', () => {
    expect(matchesModelEntryQuery(entries[0]!, 'claude')).toBe(true);
    expect(matchesModelEntryQuery(entries[1]!, 'qwen3-coder')).toBe(true);
    expect(matchesModelEntryQuery(entries[1]!, 'dashscope.aliyuncs.com')).toBe(
      true,
    );
    expect(matchesModelEntryQuery(entries[0]!, 'dashscope')).toBe(false);
  });

  it('distinguishes keyword matches from model matches and respects modifiedOnly', () => {
    const modifiedKeys = new Set(['anthropic/claude-3-7-sonnet']);

    // Generic keyword match shows all models (kind: 'keyword'), even with an empty catalog.
    expect(
      matchModelManagementFilter({
        entries: [],
        normalizedQuery: 'add model',
        modifiedOnly: false,
        modifiedPreferenceKeys: new Set(),
        t: en,
      }),
    ).toEqual({ kind: 'keyword', matchedCount: 1 });

    expect(
      matchModelManagementFilter({
        entries,
        normalizedQuery: '上下文窗口',
        modifiedOnly: false,
        modifiedPreferenceKeys: modifiedKeys,
        t: zh,
      }),
    ).toEqual({ kind: 'keyword', matchedCount: 1 });

    // Specific model name / id / host match returns kind: 'model' with the matched row count.
    expect(
      matchModelManagementFilter({
        entries,
        normalizedQuery: 'dashscope.aliyuncs.com',
        modifiedOnly: false,
        modifiedPreferenceKeys: modifiedKeys,
        t: en,
      }),
    ).toEqual({ kind: 'model', matchedCount: 1 });

    // modifiedOnly alone includes model-management only when modified models exist.
    expect(
      matchModelManagementFilter({
        entries,
        normalizedQuery: '',
        modifiedOnly: true,
        modifiedPreferenceKeys: new Set(),
        t: en,
      }),
    ).toBeNull();
    expect(
      matchModelManagementFilter({
        entries,
        normalizedQuery: '',
        modifiedOnly: true,
        modifiedPreferenceKeys: modifiedKeys,
        t: en,
      }),
    ).toEqual({ kind: 'keyword', matchedCount: 1 });

    // modifiedOnly + model query intersects modified models so unmodified models never produce an empty card.
    expect(
      matchModelManagementFilter({
        entries,
        normalizedQuery: 'qwen3',
        modifiedOnly: true,
        modifiedPreferenceKeys: modifiedKeys,
        t: en,
      }),
    ).toBeNull();
    expect(
      matchModelManagementFilter({
        entries,
        normalizedQuery: 'claude',
        modifiedOnly: true,
        modifiedPreferenceKeys: modifiedKeys,
        t: en,
      }),
    ).toEqual({ kind: 'model', matchedCount: 1 });
    expect(
      matchModelManagementFilter({
        entries,
        normalizedQuery: 'provider',
        modifiedOnly: true,
        modifiedPreferenceKeys: modifiedKeys,
        t: en,
      }),
    ).toEqual({ kind: 'keyword', matchedCount: 1 });
  });

  it('counts filtered category items using model-management matchedCount', () => {
    expect(
      countFilteredCategoryItems(
        [
          { items: [{ type: 'setting' }] },
          { items: [{ type: 'model-management' }, { type: 'setting' }] },
        ],
        { kind: 'keyword', matchedCount: 3 },
      ),
    ).toBe(5);
  });

  it('provides localized unsaved-draft messages across all 5 locales with Traditional zh-TW glyphs', () => {
    const keys = [
      'settings.modelPreferences.unsavedIndicator',
      'settings.modelPreferences.unsavedDialogTitle',
      'settings.modelPreferences.unsavedDialogDescription',
      'settings.modelPreferences.continueEditing',
      'settings.modelPreferences.discardChanges',
    ] as const;
    for (const lang of WEB_SHELL_LANGUAGES) {
      const translate = getTranslator(lang);
      for (const key of keys) {
        const text = translate(key);
        expect(text, `${lang}:${key}`).not.toBe(key);
        expect(text.trim().length, `${lang}:${key}`).toBeGreaterThan(0);
        if (lang !== 'en') {
          expect(text, `${lang}:${key} should be localized`).not.toBe(en(key));
        }
        if (lang === 'zh-TW') {
          expect(`${key}: ${text}`).not.toMatch(SIMPLIFIED_ONLY_GLYPHS);
        }
      }
    }
  });
});

it('matches Codex diagnostics by title and localized test label in every locale', () => {
  for (const lang of WEB_SHELL_LANGUAGES) {
    const t = getTranslator(lang);
    expect(matchesCodexDiagnosticsQuery('codex', t)).toBe(true);
    expect(
      matchesCodexDiagnosticsQuery(
        t('codexDiagnostics.title').toLowerCase(),
        t,
      ),
    ).toBe(true);
    expect(
      matchesCodexDiagnosticsQuery(t('codexDiagnostics.test').toLowerCase(), t),
    ).toBe(true);
    expect(matchesCodexDiagnosticsQuery('zzzz', t)).toBe(false);
  }
});
