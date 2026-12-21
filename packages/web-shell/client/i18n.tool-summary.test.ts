/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { getTranslator } from './i18n';
import { ZH } from './i18n-zh-cn';

describe('toolSummary i18n parity', () => {
  const TOOL_SUMMARY_KEYS = [
    'toolSummary.explicitFailed',
    'toolSummary.explicitCancelled',
    'toolSummary.mcp.running',
    'toolSummary.mcp.completed',
    'toolSummary.mcp.failed',
    'toolSummary.mcp.cancelled',
    'toolSummary.browser.open.running',
    'toolSummary.browser.open.completed',
    'toolSummary.browser.open.failed',
    'toolSummary.browser.open.cancelled',
    'toolSummary.browser.script.running',
    'toolSummary.browser.script.completed',
    'toolSummary.browser.script.failed',
    'toolSummary.browser.script.cancelled',
    'toolSummary.browser.click.running',
    'toolSummary.browser.click.completed',
    'toolSummary.browser.click.failed',
    'toolSummary.browser.click.cancelled',
    'toolSummary.browser.fill.running',
    'toolSummary.browser.fill.completed',
    'toolSummary.browser.fill.failed',
    'toolSummary.browser.fill.cancelled',
    'toolSummary.browser.screenshot.running',
    'toolSummary.browser.screenshot.completed',
    'toolSummary.browser.screenshot.failed',
    'toolSummary.browser.screenshot.cancelled',
    'toolSummary.browser.snapshot.running',
    'toolSummary.browser.snapshot.completed',
    'toolSummary.browser.snapshot.failed',
    'toolSummary.browser.snapshot.cancelled',
    'toolSummary.browser.wait.running',
    'toolSummary.browser.wait.completed',
    'toolSummary.browser.wait.failed',
    'toolSummary.browser.wait.cancelled',
    'toolSummary.browser.close.running',
    'toolSummary.browser.close.completed',
    'toolSummary.browser.close.failed',
    'toolSummary.browser.close.cancelled',
    'toolSummary.browser.listPages.running',
    'toolSummary.browser.listPages.completed',
    'toolSummary.browser.listPages.failed',
    'toolSummary.browser.listPages.cancelled',
    'toolSummary.browser.selectPage.running',
    'toolSummary.browser.selectPage.completed',
    'toolSummary.browser.selectPage.failed',
    'toolSummary.browser.selectPage.cancelled',
  ] as const;

  it('defines distinct localized copy in both en and zh-CN', () => {
    const en = getTranslator('en');
    const zh = getTranslator('zh-CN');
    const vars = {
      action: 'Open',
      tool: 'browser.click',
      target: 'example.com',
    };
    for (const key of TOOL_SUMMARY_KEYS) {
      expect(Object.hasOwn(ZH, key), `ZH catalog missing ${key}`).toBe(true);
      const enText = en(key, vars);
      const zhText = zh(key, vars);
      expect(enText, `en missing ${key}`).not.toBe(key);
      expect(zhText, `zh-CN missing ${key}`).not.toBe(key);
      expect(zhText, `zh-CN untranslated ${key}`).not.toBe(enText);
    }
  });
});
