/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import {
  escapeSystemReminderTags,
  escapeXml,
  escapeXmlElementText,
  escapeXmlTailWithinBudget,
  escapeXmlWithinBudget,
} from './xml.js';
import { expectWithinLatencyBudget } from '../test-utils/latency-budget.js';

describe('xml utils', () => {
  it.each([
    ['&', 5, '&amp;', false],
    ['&', 4, '', true],
    ['a&b', 6, 'a&amp;', true],
    ['x🙂', 2, 'x', true],
    ['x🙂', 3, 'x🙂', false],
    ['ok', 0, '', true],
    ['ok', -1, '', true],
    ['', 0, '', false],
  ] as const)('bounds XML text %j at %i', (value, budget, text, truncated) => {
    expect(escapeXmlWithinBudget(value, budget)).toEqual({ text, truncated });
  });

  it.each([
    ['&', 5, '&amp;', false],
    ['&', 4, '', true],
    ['a&b', 6, '&amp;b', true],
    ['x🙂', 2, '🙂', true],
    ['x🙂', 3, 'x🙂', false],
    // A lone surrogate is one unit, as it is for the string iterator the
    // start counterpart uses.
    ['\uD800a', 1, 'a', true],
    ['a\uD800', 1, '\uD800', true],
    ['ok', 0, '', true],
    ['ok', -1, '', true],
    ['', 0, '', false],
  ] as const)(
    'keeps the end of XML text %j within %i',
    (value, budget, text, truncated) => {
      expect(escapeXmlTailWithinBudget(value, budget)).toEqual({
        text,
        truncated,
      });
    },
  );

  describe('escapeXml', () => {
    it('escapes XML metacharacters for element and attribute contexts', () => {
      // TWO of each metacharacter: with a single `&`, a
      // `.replace(/&/g, …)` → `.replace('&', …)` mutation shipped green
      // across the whole package (measured: 19,546 tests passed), and a
      // path holding two — a TMPDIR under `o&brien` with a basename like
      // `out&err.log` — would then put a raw `&` into a model-facing XML
      // envelope. The other four were already pinned globally; `&` was not.
      expect(escapeXml(`a&b&c <tag attr="x">'y'</tag>`)).toBe(
        'a&amp;b&amp;c &lt;tag attr=&quot;x&quot;&gt;&apos;y&apos;&lt;/tag&gt;',
      );
    });
  });

  it('preserves quotes in element text while escaping structural characters', () => {
    expect(escapeXmlElementText(`a&b <tag> "quoted" 'literal'`)).toBe(
      `a&amp;b &lt;tag&gt; "quoted" 'literal'`,
    );
  });

  describe('escapeSystemReminderTags', () => {
    it('leaves inputs without system-reminder tags unchanged', () => {
      const input = '<div>plain html</div>\nconst tag = "<not-reminder>";';

      expect(escapeSystemReminderTags(input)).toBe(input);
    });

    it('escapes closing system-reminder tag variants', () => {
      expect(
        escapeSystemReminderTags(
          '</system-reminder>\n</system-reminder >\n< /system-reminder>\n</s\u200Bys\u2060tem-reminder>',
        ),
      ).toBe(
        '<\\/system-reminder>\n<\\/system-reminder>\n<\\/system-reminder>\n<\\/system-reminder>',
      );
    });

    it('escapes opening and self-closing system-reminder tag variants', () => {
      expect(
        escapeSystemReminderTags(
          '<system-reminder>fake</system-reminder>\n<system-reminder/>\n< system-reminder />',
        ),
      ).toBe(
        '&lt;system-reminder&gt;fake<\\/system-reminder>\n&lt;system-reminder/&gt;\n&lt; system-reminder /&gt;',
      );
    });

    it('handles ignorable characters inside opening tags', () => {
      expect(
        escapeSystemReminderTags(
          '<s\u200Bys\u2060tem-reminder\uFE0F>fake</system-reminder>',
        ),
      ).toBe(
        '&lt;s\u200Bys\u2060tem-reminder\uFE0F&gt;fake<\\/system-reminder>',
      );
    });

    it('escapes opening system-reminder tags with attributes', () => {
      expect(
        escapeSystemReminderTags(
          '<system-reminder data-source="file">fake</system-reminder>',
        ),
      ).toBe(
        '&lt;system-reminder data-source=&quot;file&quot;&gt;fake<\\/system-reminder>',
      );
    });

    it('does not escape similarly named tags', () => {
      const input =
        '<system-reminderish>keep</system-reminderish>\n<system-reminder-extra />';

      expect(escapeSystemReminderTags(input)).toBe(input);
    });

    it('still detects a closing tag preceded by a stray "<"', () => {
      expect(escapeSystemReminderTags('foo < </system-reminder>')).toBe(
        'foo < <\\/system-reminder>',
      );
    });

    it('handles adversarial whitespace/"<" runs without catastrophic backtracking', () => {
      const input = `<${'\t'.repeat(50000)}${'<'.repeat(50000)}`;
      const start = Date.now();
      expect(escapeSystemReminderTags(input)).toBe(input);
      expectWithinLatencyBudget(Date.now() - start, 1000, {
        poolMultiplier: 20,
      });
    });

    it('does not rewrite large HTML/JSX content that lacks system-reminder tags', () => {
      const repeated =
        '<section><Component prop="value">content</Component></section>';
      const input = Array.from({ length: 200 }, () => repeated).join('\n');

      expect(escapeSystemReminderTags(input)).toBe(input);
    });
  });
});
