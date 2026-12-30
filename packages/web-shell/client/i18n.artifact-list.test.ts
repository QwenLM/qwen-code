/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { getTranslator } from './i18n';
import { WEB_SHELL_LANGUAGES } from './i18n-language';
import { SIMPLIFIED_ONLY_GLYPHS } from './test/zh-tw-glyphs';
import * as messages from './components/artifacts/artifact-list-messages';
import * as transcriptStub from './components/artifacts/artifact-list-messages.transcript-stub';

const ARTIFACT_LIST_KEYS = [
  'artifactList.search',
  'artifactList.deliverables',
  'artifactList.references',
  'artifactList.thisTurn',
  'artifactList.earlier',
  'artifactList.noMatches',
] as const;

describe('artifact list i18n catalog parity', () => {
  it('defines every artifactList.* key in all shipped Web Shell locales', () => {
    for (const key of ARTIFACT_LIST_KEYS) {
      const en = getTranslator('en')(key);
      expect(en).not.toBe(key);
      for (const language of WEB_SHELL_LANGUAGES) {
        const translated = getTranslator(language)(key);
        expect(translated).not.toBe(key);
        expect(translated.trim()).not.toBe('');
        if (language !== 'en') {
          expect(translated).not.toBe(en);
        }
        if (language === 'zh-TW') {
          expect(`${key}: ${translated}`).not.toMatch(SIMPLIFIED_ONLY_GLYPHS);
        }
      }
    }
    expect(getTranslator('ar')('artifactList.thisTurn')).toBe('هذه الجولة');
  });

  it('keeps the transcript stub exports aligned and empty', () => {
    expect(Object.keys(transcriptStub).sort()).toEqual(
      Object.keys(messages).sort(),
    );
    for (const value of Object.values(transcriptStub)) {
      expect(value).toEqual({});
    }
  });
});
