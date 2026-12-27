import { describe, expect, it } from 'vitest';
import { getTranslator } from '../i18n.js';
import { SIMPLIFIED_ONLY_GLYPHS } from '../test/zh-tw-glyphs.js';
import {
  CARE_MODE_MESSAGES_AR,
  CARE_MODE_MESSAGES_EN,
  CARE_MODE_MESSAGES_JA,
  CARE_MODE_MESSAGES_RU,
  CARE_MODE_MESSAGES_ZH,
  CARE_MODE_MESSAGES_ZH_TW,
} from './care-mode-messages.js';
import * as careModeStub from './care-mode-messages.transcript-stub.js';

describe('care-mode i18n catalogs and transcript stub', () => {
  const enKeys = Object.keys(CARE_MODE_MESSAGES_EN).sort();

  it('keeps exact key parity across EN, ZH, ZH_TW, RU, AR, and JA', () => {
    expect(enKeys.length).toBeGreaterThan(0);
    for (const [, catalog] of [
      ['ZH', CARE_MODE_MESSAGES_ZH],
      ['ZH_TW', CARE_MODE_MESSAGES_ZH_TW],
      ['RU', CARE_MODE_MESSAGES_RU],
      ['AR', CARE_MODE_MESSAGES_AR],
      ['JA', CARE_MODE_MESSAGES_JA],
    ] as const) {
      expect(Object.keys(catalog).sort()).toEqual(enKeys);
    }
  });

  it('resolves every careMode key in all five locales without English leakage or simplified glyphs in zh-TW', () => {
    const en = getTranslator('en');
    const locales = ['zh-CN', 'zh-TW', 'ru', 'ar', 'ja'] as const;

    for (const key of enKeys) {
      const enText = en(key);
      expect(enText).not.toBe(key);
      expect(enText.trim().length).toBeGreaterThan(0);

      for (const locale of locales) {
        const translated = getTranslator(locale)(key);
        expect(translated).not.toBe(key);
        expect(translated.trim().length).toBeGreaterThan(0);
        expect(translated).not.toBe(enText);
        if (locale === 'zh-TW') {
          expect(`${key}: ${translated}`).not.toMatch(SIMPLIFIED_ONLY_GLYPHS);
        }
      }
    }
  });

  it('pins exact localized Care Mode titles across every shipped locale', () => {
    expect(getTranslator('en')('careMode.title')).toBe('Care mode');
    expect(getTranslator('zh-CN')('careMode.title')).toBe('关怀模式');
    expect(getTranslator('zh-TW')('careMode.title')).toBe('關懷模式');
    expect(getTranslator('ru')('careMode.title')).toBe('Режим заботы');
    expect(getTranslator('ar')('careMode.title')).toBe('وضع الرعاية');
    expect(getTranslator('ja')('careMode.title')).toBe('ケアモード');
  });

  it('exports empty objects for every locale in the transcript stub', () => {
    expect(careModeStub.CARE_MODE_MESSAGES_EN).toEqual({});
    expect(careModeStub.CARE_MODE_MESSAGES_ZH).toEqual({});
    expect(careModeStub.CARE_MODE_MESSAGES_ZH_TW).toEqual({});
    expect(careModeStub.CARE_MODE_MESSAGES_RU).toEqual({});
    expect(careModeStub.CARE_MODE_MESSAGES_AR).toEqual({});
    expect(careModeStub.CARE_MODE_MESSAGES_JA).toEqual({});
  });
});
