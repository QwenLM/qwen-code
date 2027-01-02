/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { WEB_SHELL_LANGUAGES } from '../i18n-language';
import { SIMPLIFIED_ONLY_GLYPHS } from '../test/zh-tw-glyphs';
import { clientVersionMessages } from './client-version-messages';

describe('clientVersionMessages', () => {
  it('defines non-empty localized copy for every Web Shell language', () => {
    for (const language of WEB_SHELL_LANGUAGES) {
      const catalog = clientVersionMessages[language];
      expect(catalog).toBeDefined();
      const updated = catalog.updated('v0.30.3', 'v0.30.2');
      expect(updated).toContain('v0.30.3');
      expect(updated).toContain('v0.30.2');
      expect(catalog.reload.trim().length).toBeGreaterThan(0);
      expect(catalog.reopenHint.trim().length).toBeGreaterThan(0);
      expect(catalog.dismiss.trim().length).toBeGreaterThan(0);
      if (language !== 'en') {
        expect(updated).not.toBe(
          clientVersionMessages.en.updated('v0.30.3', 'v0.30.2'),
        );
        expect(catalog.reload).not.toBe(clientVersionMessages.en.reload);
        expect(catalog.reopenHint).not.toBe(
          clientVersionMessages.en.reopenHint,
        );
        expect(catalog.dismiss).not.toBe(clientVersionMessages.en.dismiss);
      }
    }
  });

  it('uses Traditional Chinese glyphs in zh-TW', () => {
    const tw = clientVersionMessages['zh-TW'];
    const allTw = [
      tw.updated('v0.30.3', 'v0.30.2'),
      tw.reload,
      tw.reopenHint,
      tw.dismiss,
    ].join(' ');
    expect(SIMPLIFIED_ONLY_GLYPHS.test(allTw)).toBe(false);
  });
});
