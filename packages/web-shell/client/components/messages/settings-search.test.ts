/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { getTranslator } from '../../i18n';
import {
  isSettingVisibleInScope,
  matchesLocalSettingQuery,
} from './settings-search';

it.each(['serve.newSessionModel', 'serve.subSessionModel'])(
  'only offers %s on writable workspaces',
  (key) => {
    const setting: Parameters<typeof isSettingVisibleInScope>[0] = {
      key,
      label: key,
      category: 'Model',
      type: 'enum',
      default: 'default',
      requiresRestart: false,
      values: { effective: 'default' },
      writableScopes: ['workspace'],
    };
    expect(isSettingVisibleInScope(setting, 'workspace', true)).toBe(true);
    expect(isSettingVisibleInScope(setting, 'workspace', false)).toBe(false);
    expect(isSettingVisibleInScope(setting, 'user', true)).toBe(false);
    expect(
      isSettingVisibleInScope(
        { ...setting, writableScopes: [] },
        'workspace',
        true,
      ),
    ).toBe(false);
    expect(getTranslator('zh-CN')(`settings.option.${key}.default`)).toBe(
      '沿用代理默认模型',
    );
  },
);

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
});
