/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { getDialogSettingKeys } from './settingsUtils.js';

describe('getDialogSettingKeys', () => {
  it('keeps the language settings together', () => {
    const dialogKeys = getDialogSettingKeys();
    const languageIndex = dialogKeys.indexOf('general.language');

    expect(languageIndex).toBeGreaterThanOrEqual(0);
    expect(dialogKeys.slice(languageIndex, languageIndex + 3)).toEqual([
      'general.language',
      'general.outputLanguage',
      'general.displayLanguage',
    ]);
  });
});
