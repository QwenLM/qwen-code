/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { WEB_SHELL_LANGUAGES, getTranslator } from './i18n';
import { SIMPLIFIED_ONLY_GLYPHS } from './test/zh-tw-glyphs';

const WEB_PREVIEW_KEYS = [
  'webPreview.reuse',
  'webPreview.new',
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
  'webPreview.commandBlocked',
  'webPreview.addBlocked',
  'webPreview.draftFull',
] as const;

describe('web preview catalog parity', () => {
  it('localizes preview keys in every shipped catalog', () => {
    const en = getTranslator('en');
    for (const key of WEB_PREVIEW_KEYS) {
      const source = en(key);
      expect(source).not.toBe(key);
      for (const language of WEB_SHELL_LANGUAGES) {
        if (language === 'en') continue;
        const translated = getTranslator(language)(key);
        expect(translated).not.toBe(key);
        expect(translated).not.toBe(source);
        if (language === 'zh-TW') {
          expect(`${key}: ${translated}`).not.toMatch(SIMPLIFIED_ONLY_GLYPHS);
        }
      }
    }
  });

  it('uses the on-screen Japanese labels in reload hints', () => {
    const ja = getTranslator('ja');
    expect(ja('webPreview.startReload')).toContain(ja('webPreview.inspect'));
    expect(ja('webPreview.remoteCapture')).toContain(ja('webPreview.inspect'));
    expect(ja('webPreview.remoteCapture')).toContain(
      ja('webPreview.diagnostics'),
    );
  });
});
