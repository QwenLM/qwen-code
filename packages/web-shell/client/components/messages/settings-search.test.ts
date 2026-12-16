/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { getTranslator } from '../../i18n';
import { matchesLocalSettingQuery } from './settings-search';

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
