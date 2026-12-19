// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { SIMPLIFIED_ONLY_GLYPHS } from '../../test/zh-tw-glyphs';
import { WEB_SHELL_LANGUAGES } from '../../i18n-language';
import { prMessages, prPrompt } from './pr-messages';
import type { PrSuggestionKind } from '../../utils/pr-suggestions';

const kinds: readonly PrSuggestionKind[] = [
  'conflict',
  'ci',
  'verification',
  'review',
  'changes',
  'comment',
  'all',
  'analyze',
  'deep',
];

describe('pr-messages i18n catalog', () => {
  it('defines every label and prompt field for every locale', () => {
    for (const language of WEB_SHELL_LANGUAGES) {
      const messages = prMessages[language];
      expect(Object.keys(messages.labels).sort()).toEqual([...kinds].sort());
      for (const value of Object.values(messages.labels)) {
        expect(value.trim()).not.toBe('');
      }
      for (const field of ['check', 'push', 'read', 'all', 'deep'] as const) {
        expect(messages[field].trim()).not.toBe('');
      }
      for (const kind of kinds) {
        const prompt = prPrompt(
          messages,
          kind,
          'https://github.com/o/r/pull/1',
        );
        expect(prompt).toContain(messages.labels[kind]);
        expect(prompt).toContain('https://github.com/o/r/pull/1');
      }
      expect(
        prPrompt(messages, 'verification', 'https://github.com/o/r/pull/1'),
      ).toContain(messages.push);
      expect(prMessages.en.all.toLowerCase()).toContain('verification');
      expect(prMessages['zh-CN'].all).toContain('验证');
    }
  });

  it('keeps every zh-TW message free of Simplified-only glyphs', () => {
    const zhTW = prMessages['zh-TW'];
    const entries: Array<[string, string]> = [
      ...Object.entries(zhTW.labels),
      ...(['check', 'push', 'read', 'all', 'deep'] as const).map(
        (field) => [field, zhTW[field]] as [string, string],
      ),
    ];
    for (const [key, value] of entries) {
      expect(`${key}: ${value}`).not.toMatch(SIMPLIFIED_ONLY_GLYPHS);
    }
  });
});
