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
  'review',
  'changes',
  'comment',
  'all',
  'analyze',
  'deep',
];

const textFields = [
  'check',
  'push',
  'read',
  'all',
  'deep',
  'stripLabel',
  'moreActions',
  'previewAndEdit',
  'dismiss',
  'refresh',
  'refreshing',
  'stale',
] as const;

const signalFields = [
  'conflict',
  'ciFailed',
  'ciFailedCount',
  'changesRequested',
  'unresolvedReviewOne',
  'unresolvedReviews',
  'newComment',
] as const;

describe('pr-messages i18n catalog', () => {
  it('defines every label, strip copy, signal and prompt field for every locale', () => {
    for (const language of WEB_SHELL_LANGUAGES) {
      const messages = prMessages[language];
      expect(Object.keys(messages.labels).sort()).toEqual([...kinds].sort());
      for (const value of Object.values(messages.labels)) {
        expect(value.trim()).not.toBe('');
      }
      for (const field of textFields) {
        expect(messages[field].trim()).not.toBe('');
      }
      expect(Object.keys(messages.signals).sort()).toEqual(
        [...signalFields].sort(),
      );
      for (const field of signalFields) {
        expect(messages.signals[field].trim()).not.toBe('');
      }
      expect(messages.signals.ciFailedCount).toContain('{count}');
      expect(messages.signals.unresolvedReviews).toContain('{count}');
      for (const kind of kinds) {
        const prompt = prPrompt(
          messages,
          kind,
          'https://github.com/o/r/pull/1',
        );
        expect(prompt).toContain(messages.labels[kind]);
        expect(prompt).toContain('https://github.com/o/r/pull/1');
      }
    }
  });

  it('keeps every zh-TW message free of Simplified-only glyphs', () => {
    const zhTW = prMessages['zh-TW'];
    const entries: Array<[string, string]> = [
      ...Object.entries(zhTW.labels),
      ...textFields.map((field) => [field, zhTW[field]] as [string, string]),
      ...signalFields.map(
        (field) =>
          [`signals.${field}`, zhTW.signals[field]] as [string, string],
      ),
    ];
    for (const [key, value] of entries) {
      expect(`${key}: ${value}`).not.toMatch(SIMPLIFIED_ONLY_GLYPHS);
    }
  });
});
