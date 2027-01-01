/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { WEB_SHELL_LANGUAGES } from '../../../i18n-language';
import {
  MANAGED_STATUS_MESSAGES,
  interpolateStatusMessage,
} from './managed-status-messages';

function placeholders(template: string): string[] {
  return Array.from(
    template.matchAll(/\{(\w+)\}/g),
    (match) => match[1]!,
  ).sort();
}

describe('managed-status-messages', () => {
  it('keeps keys and interpolation placeholders in parity across all locales', () => {
    const englishKeys = Object.keys(MANAGED_STATUS_MESSAGES.en).sort();
    for (const language of WEB_SHELL_LANGUAGES) {
      const catalog = MANAGED_STATUS_MESSAGES[language];
      expect(Object.keys(catalog).sort()).toEqual(englishKeys);
      for (const key of englishKeys as Array<
        keyof typeof MANAGED_STATUS_MESSAGES.en
      >) {
        expect(placeholders(catalog[key])).toEqual(
          placeholders(MANAGED_STATUS_MESSAGES.en[key]),
        );
      }
    }
  });

  it('interpolates known placeholders and preserves missing ones', () => {
    expect(interpolateStatusMessage('{count} active', { count: 2 })).toBe(
      '2 active',
    );
    expect(interpolateStatusMessage('{count} active')).toBe('{count} active');
    expect(interpolateStatusMessage('{a} {b}', { a: 1 })).toBe('1 {b}');
  });
});
