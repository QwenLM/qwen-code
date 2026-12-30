// @vitest-environment node
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { resolve } from 'node:path';
import { normalizePath } from 'vite';
import { describe, expect, it } from 'vitest';
import { TRANSCRIPT_STUBS } from '../vite.lib.config';
import { getTranslator } from './i18n';
import { WEB_SHELL_LANGUAGES } from './i18n-language';
import { SIMPLIFIED_ONLY_GLYPHS } from './test/zh-tw-glyphs';
import * as messages from './components/artifacts/artifact-list-messages';
import * as transcriptStub from './components/artifacts/artifact-list-messages.transcript-stub';

const MODULE_PATH = 'artifact-list-messages.ts';
const STUB_PATH = 'artifact-list-messages.transcript-stub.ts';
const ARTIFACT_LIST_MODULE_PATH = normalizePath(
  resolve(import.meta.dirname, `./components/artifacts/${MODULE_PATH}`),
);
const ARTIFACT_LIST_STUB_PATH = normalizePath(
  resolve(import.meta.dirname, `./components/artifacts/${STUB_PATH}`),
);

const LOCALE_PACKS = {
  en: messages.ARTIFACT_LIST_MESSAGES_EN,
  'zh-CN': messages.ARTIFACT_LIST_MESSAGES_ZH,
  'zh-TW': messages.ARTIFACT_LIST_MESSAGES_ZH_TW,
  ja: messages.ARTIFACT_LIST_MESSAGES_JA,
  ru: messages.ARTIFACT_LIST_MESSAGES_RU,
  ar: messages.ARTIFACT_LIST_MESSAGES_AR,
} as const;

describe('artifact list i18n catalog parity', () => {
  it('keeps identical derived key sets across all six locale packs', () => {
    const enKeys = Object.keys(messages.ARTIFACT_LIST_MESSAGES_EN).sort();
    expect(enKeys.length).toBeGreaterThan(0);
    for (const [language, pack] of Object.entries(LOCALE_PACKS)) {
      expect(`${language}:${Object.keys(pack).sort().join(',')}`).toBe(
        `${language}:${enKeys.join(',')}`,
      );
    }
  });

  it('localizes list controls and file metadata in every shipped locale', () => {
    for (const key of [
      ...Object.keys(messages.ARTIFACT_LIST_MESSAGES_EN),
      'artifact.field.updated',
      'artifact.value.status.changed',
      'artifact.value.status.missing',
    ]) {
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

  it('registers the artifact-list catalog transcript stub', () => {
    expect(TRANSCRIPT_STUBS.get(ARTIFACT_LIST_MODULE_PATH)).toBe(
      ARTIFACT_LIST_STUB_PATH,
    );
  });
});
