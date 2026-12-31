/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { AR_INTERACTIVE_MESSAGES } from './i18n/ar-interactive';
import { JA } from './i18n-ja';
import { RU_PART3 } from './i18n-ru-part3';

const PREVIEW_SERVICE_KEYS = [
  'webPreview.services.heading',
  'webPreview.services.monitor',
  'webPreview.services.published',
  'webPreview.services.local',
] as const;

describe('web preview service catalogs', () => {
  it.each([
    ['ja', JA],
    ['ru', RU_PART3],
    ['ar', AR_INTERACTIVE_MESSAGES],
  ])('%s defines every preview service key', (_locale, catalog) => {
    for (const key of PREVIEW_SERVICE_KEYS) {
      expect(catalog[key]).toBeTruthy();
    }
  });

  it('uses the on-screen Japanese Inspect label in reload hints', () => {
    expect(JA['webPreview.startReload']).toContain('要素を選択');
    expect(JA['webPreview.remoteCapture']).toContain('要素を選択');
  });
});
