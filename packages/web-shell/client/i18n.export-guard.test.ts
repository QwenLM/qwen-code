/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';

const UPDATE_COPY_KEYS = [
  'update.adoptTitle',
  'update.retryTitle',
  'update.adoptButton',
  'update.adoptHint',
] as const;
const VARS = { version: '0.35.0' };

describe('export transcript i18n guard', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.resetModules();
  });

  it('omits interactive update consent copy when __QWEN_HTML_EXPORT__ is defined', async () => {
    vi.stubGlobal('__QWEN_HTML_EXPORT__', true);
    vi.resetModules();
    const { getTranslator } = await import('./i18n');
    const { ZH } = await import('./i18n-zh-cn');
    for (const key of UPDATE_COPY_KEYS) {
      expect(getTranslator('en')(key, VARS)).toBe(key);
      expect(ZH[key]).toBeUndefined();
    }
  });

  it('keeps interactive update consent copy in the normal Web Shell', async () => {
    vi.resetModules();
    const { getTranslator } = await import('./i18n');
    const { ZH } = await import('./i18n-zh-cn');
    for (const key of UPDATE_COPY_KEYS) {
      expect(getTranslator('en')(key, VARS)).not.toBe(key);
      expect(ZH[key]).toBeDefined();
    }
  });
});
