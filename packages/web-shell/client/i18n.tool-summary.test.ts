/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { getTranslator, TOOL_SUMMARY_KEYS } from './i18n';
import { ZH } from './i18n-zh-cn';

describe('toolSummary i18n parity', () => {
  it('defines distinct localized copy in both en and zh-CN', () => {
    const en = getTranslator('en');
    const zh = getTranslator('zh-CN');
    const vars = {
      action: 'Open',
      tool: 'browser.click',
      target: 'example.com',
    };
    expect(TOOL_SUMMARY_KEYS.length).toBeGreaterThan(0);
    for (const key of TOOL_SUMMARY_KEYS) {
      expect(Object.hasOwn(ZH, key), `ZH catalog missing ${key}`).toBe(true);
      const enText = en(key, vars);
      const zhText = zh(key, vars);
      expect(enText, `en missing ${key}`).not.toBe(key);
      expect(zhText, `zh-CN missing ${key}`).not.toBe(key);
      expect(zhText, `zh-CN untranslated ${key}`).not.toBe(enText);
      const probe = {
        action: 'action-42',
        tool: 'tool-42',
        target: 'target-42',
      };
      for (const value of Object.values(probe)) {
        if (en(key, probe).includes(value)) {
          expect(zh(key, probe)).toContain(value);
        }
      }
    }
  });
});
