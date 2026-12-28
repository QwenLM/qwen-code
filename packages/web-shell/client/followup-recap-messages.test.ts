/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { followupRecapMessages } from './followup-recap-messages';
import { WEB_SHELL_LANGUAGES } from './i18n-language';
import { SIMPLIFIED_ONLY_GLYPHS } from './test/zh-tw-glyphs';

const FIELDS = ['enabled', 'count', 'inline', 'list', 'managed'] as const;

describe('followupRecapMessages', () => {
  it('defines every field in all five languages', () => {
    expect(Object.keys(followupRecapMessages).sort()).toEqual(
      [...WEB_SHELL_LANGUAGES].sort(),
    );
    for (const language of WEB_SHELL_LANGUAGES) {
      expect(Object.keys(followupRecapMessages[language]).sort()).toEqual(
        [...FIELDS].sort(),
      );
      for (const field of FIELDS) {
        expect(
          followupRecapMessages[language][field].trim().length,
        ).toBeGreaterThan(0);
      }
    }
  });

  it('keeps every zh-TW value free of Simplified-only glyphs', () => {
    for (const field of FIELDS) {
      expect(`${field}: ${followupRecapMessages['zh-TW'][field]}`).not.toMatch(
        SIMPLIFIED_ONLY_GLYPHS,
      );
    }
  });
});
