/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { AR_INTERACTIVE_MESSAGES } from './i18n/ar-interactive';
import { JA } from './i18n-ja';
import { RU_PART3 } from './i18n-ru-part3';

const PREVIEW_KEYS = [
  'webPreview.copyAddress',
  'webPreview.loadingFrame',
  'webPreview.checkFrame',
  'webPreview.waitingBridge',
  'webPreview.retryCapture',
  'webPreview.startReload',
  'webPreview.stopReload',
  'webPreview.remoteCapture',
  'webPreview.addressCopied',
  'webPreview.copyFailed',
  'webPreview.previousRoute',
  'webPreview.nextRoute',
  'webPreview.entryAddress',
  'webPreview.currentAddress',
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
  ])('%s defines every preview key', (_locale, catalog) => {
    for (const key of PREVIEW_KEYS) {
      expect(catalog[key]).toBeTruthy();
    }
  });

  it('uses the on-screen Japanese labels in reload hints', () => {
    expect(JA['webPreview.startReload']).toContain(JA['webPreview.inspect']);
    expect(JA['webPreview.remoteCapture']).toContain(JA['webPreview.inspect']);
    expect(JA['webPreview.remoteCapture']).toContain(
      JA['webPreview.diagnostics'],
    );
  });
});
