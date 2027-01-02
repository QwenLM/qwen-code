/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { expect, it } from 'vitest';
import { WEB_SHELL_LANGUAGES } from '../../i18n-language';
import { publicationMessages } from './publication-messages';

it('keeps publication messages key-parity across languages with non-empty values', () => {
  const keys = Object.keys(publicationMessages.en).sort();
  for (const language of WEB_SHELL_LANGUAGES) {
    const messages = publicationMessages[language];
    expect(Object.keys(messages).sort()).toEqual(keys);
    for (const value of Object.values(messages)) {
      expect(value.trim().length).toBeGreaterThan(0);
    }
  }
});
