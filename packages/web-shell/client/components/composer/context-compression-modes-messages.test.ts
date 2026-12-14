import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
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

const CONFIG_PATH = fileURLToPath(
  new URL('../../../vite.lib.config.ts', import.meta.url),
);
const MODULE =
  './client/components/composer/context-compression-modes-messages.ts';
const STUB =
  './client/components/composer/context-compression-modes-messages.transcript-stub.ts';

function transcriptStubPairs(): string[][] {
  const source = readFileSync(CONFIG_PATH, 'utf8').replace(/^\s*\/\/.*$/gm, '');
  const start = source.indexOf('const TRANSCRIPT_STUBS = new Map(');
  if (start < 0) throw new Error('TRANSCRIPT_STUBS map not found');
  const end = source.indexOf('\n);', start);
  if (end < 0) throw new Error('TRANSCRIPT_STUBS map is not closed');
  const body = source.slice(start, end);
  const pairs: string[][] = [];
  for (const match of body.matchAll(/\[\s*'([^']+)',\s*'([^']+)',\s*\]/g)) {
    pairs.push([match[1]!, match[2]!]);
  }
  return pairs;
}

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

  it('maps the catalog module to its empty stub for transcript builds', () => {
    const pairs = transcriptStubPairs();
    expect(pairs.length).toBeGreaterThan(0);
    expect(pairs.filter(([from]) => from === MODULE)).toEqual([[MODULE, STUB]]);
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
