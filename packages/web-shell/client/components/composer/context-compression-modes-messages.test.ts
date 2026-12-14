import { describe, expect, it } from 'vitest';
import { getTranslator } from '../../i18n';
import { SIMPLIFIED_ONLY_GLYPHS } from '../../test/zh-tw-glyphs';
import {
  CONTEXT_COMPRESSION_MODES_MESSAGES_AR,
  CONTEXT_COMPRESSION_MODES_MESSAGES_EN,
  CONTEXT_COMPRESSION_MODES_MESSAGES_RU,
  CONTEXT_COMPRESSION_MODES_MESSAGES_ZH,
  CONTEXT_COMPRESSION_MODES_MESSAGES_ZH_TW,
} from './context-compression-modes-messages';
import * as transcriptStub from './context-compression-modes-messages.transcript-stub';

const catalogs = {
  en: CONTEXT_COMPRESSION_MODES_MESSAGES_EN,
  'zh-CN': CONTEXT_COMPRESSION_MODES_MESSAGES_ZH,
  'zh-TW': CONTEXT_COMPRESSION_MODES_MESSAGES_ZH_TW,
  ru: CONTEXT_COMPRESSION_MODES_MESSAGES_RU,
  ar: CONTEXT_COMPRESSION_MODES_MESSAGES_AR,
} as const;

describe('context compression modes messages', () => {
  const keys = Object.keys(CONTEXT_COMPRESSION_MODES_MESSAGES_EN);

  it('keeps the same keys in every shipped catalog and empties the transcript stubs', () => {
    expect(keys.length).toBeGreaterThan(0);
    for (const catalog of Object.values(catalogs)) {
      expect(Object.keys(catalog).sort()).toEqual([...keys].sort());
    }
    expect(transcriptStub.CONTEXT_COMPRESSION_MODES_MESSAGES_EN).toEqual({});
    expect(transcriptStub.CONTEXT_COMPRESSION_MODES_MESSAGES_ZH).toEqual({});
    expect(transcriptStub.CONTEXT_COMPRESSION_MODES_MESSAGES_ZH_TW).toEqual({});
    expect(transcriptStub.CONTEXT_COMPRESSION_MODES_MESSAGES_RU).toEqual({});
    expect(transcriptStub.CONTEXT_COMPRESSION_MODES_MESSAGES_AR).toEqual({});
  });

  it('translates every key without falling back and preserves the counter interpolation', () => {
    const varsA = { count: 321, max: 2000 };
    const varsB = { count: 654, max: 2000 };
    for (const key of keys) {
      const enA = getTranslator('en')(key, varsA);
      expect(enA).not.toBe(key);
      for (const language of ['zh-CN', 'zh-TW', 'ru', 'ar'] as const) {
        const a = getTranslator(language)(key, varsA);
        const b = getTranslator(language)(key, varsB);
        expect(a).not.toBe(key);
        if (key === 'contextCompressionModes.instructionsCounter') {
          expect(a).toContain('321');
          expect(b).toContain('654');
        } else {
          expect(a).not.toBe(enA);
        }
        if (language === 'zh-TW') {
          expect(`${key}: ${a}`).not.toMatch(SIMPLIFIED_ONLY_GLYPHS);
        }
      }
    }
  });

  it('ships a localized argument hint for /compress and none for /compress-fast', () => {
    expect(getTranslator('en')('local.compressArgumentHint')).toBe(
      '[focus instructions]',
    );
    expect(getTranslator('zh-CN')('local.compressArgumentHint')).toBe(
      '[保留重点说明]',
    );
    expect(getTranslator('zh-TW')('local.compressArgumentHint')).toBe(
      '[保留重點說明]',
    );
    expect(getTranslator('ru')('local.compressArgumentHint')).not.toBe(
      getTranslator('en')('local.compressArgumentHint'),
    );
    expect(getTranslator('ar')('local.compressArgumentHint')).not.toBe(
      getTranslator('en')('local.compressArgumentHint'),
    );
  });
});
