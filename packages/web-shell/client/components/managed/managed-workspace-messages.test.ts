/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { AR } from '../../i18n-ar';
import { JA } from '../../i18n-ja';
import { RU } from '../../i18n-ru';
import { ZH } from '../../i18n-zh-cn';
import { ZH_TW } from '../../i18n-zh-tw';
import {
  WORKSPACE_REGISTRATION_MESSAGES_AR,
  WORKSPACE_REGISTRATION_MESSAGES_EN,
  WORKSPACE_REGISTRATION_MESSAGES_JA,
  WORKSPACE_REGISTRATION_MESSAGES_RU,
  WORKSPACE_REGISTRATION_MESSAGES_ZH,
} from './managed-workspace-messages';
import * as transcriptStub from './managed-workspace-messages.transcript-stub';

const CREDENTIAL_PREFIX = 'managed.githubPrs.credential.';
const CREDENTIAL_KEYS = Object.keys(WORKSPACE_REGISTRATION_MESSAGES_EN).filter(
  (key) => key.startsWith(CREDENTIAL_PREFIX),
);
const KEPT_VERBATIM = new Set([
  'managed.githubPrs.credential.tokenPlaceholder',
]);

const LOCALIZED_CREDENTIAL_CATALOGS: Record<string, Record<string, unknown>> = {
  'zh-CN': WORKSPACE_REGISTRATION_MESSAGES_ZH,
  'zh-TW': ZH_TW,
  ja: WORKSPACE_REGISTRATION_MESSAGES_JA,
  ru: WORKSPACE_REGISTRATION_MESSAGES_RU,
  ar: WORKSPACE_REGISTRATION_MESSAGES_AR,
};

describe('managed GitHub credential message catalogs', () => {
  it('ships every credential key in all six locales with non-English copy', () => {
    expect(CREDENTIAL_KEYS).toHaveLength(21);
    for (const [language, catalog] of Object.entries(
      LOCALIZED_CREDENTIAL_CATALOGS,
    )) {
      for (const key of CREDENTIAL_KEYS) {
        const translated = catalog[key];
        expect(
          typeof translated === 'string' && translated.length > 0,
          `${language} ${key}`,
        ).toBe(true);
        if (!KEPT_VERBATIM.has(key)) {
          expect(translated, `${language} ${key}`).not.toBe(
            WORKSPACE_REGISTRATION_MESSAGES_EN[key],
          );
        }
      }
    }
  });

  it('ships every discovery label in all six locales with non-English copy', () => {
    const keys = [
      'managed.discovery.discoveredSkills',
      'managed.discovery.contextFiles',
      'managed.discovery.rules',
    ];
    for (const [language, catalog] of Object.entries(
      LOCALIZED_CREDENTIAL_CATALOGS,
    )) {
      for (const key of keys) {
        const translated = catalog[key];
        expect(
          typeof translated === 'string' && translated.length > 0,
          `${language} ${key}`,
        ).toBe(true);
        expect(translated, `${language} ${key}`).not.toBe(
          WORKSPACE_REGISTRATION_MESSAGES_EN[key],
        );
      }
    }
  });

  it('keeps the transcript export stub empty', () => {
    expect(transcriptStub.WORKSPACE_REGISTRATION_MESSAGES_EN).toEqual({});
    expect(transcriptStub.WORKSPACE_REGISTRATION_MESSAGES_ZH).toEqual({});
    expect(transcriptStub.WORKSPACE_REGISTRATION_MESSAGES_RU).toEqual({});
    expect(transcriptStub.WORKSPACE_REGISTRATION_MESSAGES_AR).toEqual({});
    expect(transcriptStub.WORKSPACE_REGISTRATION_MESSAGES_JA).toEqual({});
  });

  it('keeps the credential keys reachable through the localized catalogs', () => {
    for (const key of CREDENTIAL_KEYS) {
      expect(ZH[key], `zh-CN ${key}`).toBe(
        WORKSPACE_REGISTRATION_MESSAGES_ZH[key],
      );
      expect(RU[key], `ru ${key}`).toBe(
        WORKSPACE_REGISTRATION_MESSAGES_RU[key],
      );
      expect(AR[key], `ar ${key}`).toBe(
        WORKSPACE_REGISTRATION_MESSAGES_AR[key],
      );
      expect(JA[key], `ja ${key}`).toBe(
        WORKSPACE_REGISTRATION_MESSAGES_JA[key],
      );
    }
  });
});
