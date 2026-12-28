/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { getTranslator } from '../i18n';
import { ZH } from '../i18n-zh-cn';
import { ZH_TW } from '../i18n-zh-tw';
import { RU } from '../i18n-ru';
import { AR } from '../i18n-ar';
import { JA } from '../i18n-ja';
import { SIMPLIFIED_ONLY_GLYPHS } from '../test/zh-tw-glyphs';
import {
  TRANSCRIPT_TOO_LARGE_MESSAGES_EN,
  TRANSCRIPT_TOO_LARGE_MESSAGES_ZH,
  TRANSCRIPT_TOO_LARGE_MESSAGES_ZH_TW,
  TRANSCRIPT_TOO_LARGE_MESSAGES_RU,
  TRANSCRIPT_TOO_LARGE_MESSAGES_AR,
  TRANSCRIPT_TOO_LARGE_MESSAGES_JA,
} from './transcript-too-large-messages';
import * as catalog from './transcript-too-large-messages';
import * as stub from './transcript-too-large-messages.transcript-stub';

const CONFIG_PATH = fileURLToPath(
  new URL('../../vite.lib.config.ts', import.meta.url),
);
const MODULE = './client/components/transcript-too-large-messages.ts';
const STUB =
  './client/components/transcript-too-large-messages.transcript-stub.ts';

const KEYS = Object.keys(TRANSCRIPT_TOO_LARGE_MESSAGES_EN);

const VARS: Record<string, Record<string, string | number> | undefined> = {
  'transcriptTooLarge.compacted': { before: '1.27 GiB', after: '153.1 MiB' },
  'transcriptTooLarge.failed': { reason: 'boom' },
  'transcriptTooLarge.reopenFailed': { reason: 'boom' },
  'transcriptTooLarge.downloadFailed': { reason: 'boom' },
};

describe('transcript-too-large catalog parity', () => {
  it('defines every key directly in each locale pack (no English fallback)', () => {
    const enKeys = [...KEYS].sort();
    expect(enKeys.length).toBeGreaterThan(0);
    for (const [name, pack] of [
      ['ZH', TRANSCRIPT_TOO_LARGE_MESSAGES_ZH],
      ['ZH_TW', TRANSCRIPT_TOO_LARGE_MESSAGES_ZH_TW],
      ['RU', TRANSCRIPT_TOO_LARGE_MESSAGES_RU],
      ['AR', TRANSCRIPT_TOO_LARGE_MESSAGES_AR],
      ['JA', TRANSCRIPT_TOO_LARGE_MESSAGES_JA],
    ] as const) {
      expect(`${name}:${Object.keys(pack).sort().join(',')}`).toBe(
        `${name}:${enKeys.join(',')}`,
      );
    }
    // The catalogs must own the keys too, so a dropped spread cannot hide
    // behind the translator's English fallback.
    for (const [name, catalog] of [
      ['ZH', ZH],
      ['ZH_TW', ZH_TW],
      ['RU', RU],
      ['AR', AR],
      ['JA', JA],
    ] as const) {
      for (const key of KEYS) {
        expect(`${name}:${key}:${Object.hasOwn(catalog, key)}`).toBe(
          `${name}:${key}:true`,
        );
      }
    }
  });

  it('keeps one empty transcript stub per real catalog export and registers it in vite.lib.config.ts', () => {
    expect(Object.keys(stub).sort()).toEqual(Object.keys(catalog).sort());
    expect(Object.keys(stub).length).toBeGreaterThan(0);
    for (const value of Object.values(stub)) {
      expect(value).toEqual({});
    }
    const configSource = readFileSync(CONFIG_PATH, 'utf8').replace(
      /^\s*\/\/.*$/gm,
      '',
    );
    expect(configSource).toContain(`'${MODULE}'`);
    expect(configSource).toContain(`'${STUB}'`);
  });

  it('translates every key away from English and keeps zh-TW traditional', () => {
    for (const key of KEYS) {
      const vars = VARS[key];
      const en = getTranslator('en')(key, vars);
      expect(en).not.toBe(key);
      for (const language of ['zh-CN', 'zh-TW', 'ru', 'ar', 'ja'] as const) {
        const translated = getTranslator(language)(key, vars);
        expect(translated).not.toBe(key);
        expect(translated).not.toBe(en);
        if (language === 'zh-TW') {
          expect(`${key}: ${translated}`).not.toMatch(SIMPLIFIED_ONLY_GLYPHS);
        }
      }
    }
  });

  it('pins the zh-CN recovery copy and the parameterized compacted/failed lines', () => {
    expect(getTranslator('zh-CN')('transcriptTooLarge.title')).toBe(
      '会话历史过大，无法打开',
    );
    expect(getTranslator('zh-CN')('transcriptTooLarge.compact')).toBe(
      '无损压缩并重新打开',
    );
    expect(
      getTranslator('zh-CN')('transcriptTooLarge.compacted', {
        before: '1.27 GiB',
        after: '153.1 MiB',
      }),
    ).toBe('已压缩：1.27 GiB → 153.1 MiB，正在重新打开…');
    expect(
      getTranslator('en')('transcriptTooLarge.failed', { reason: 'boom' }),
    ).toBe('Compaction failed: boom');
    expect(
      getTranslator('zh-CN')('transcriptTooLarge.measuredSizeCaption'),
    ).toBe('度量体积 / 上限');
    expect(getTranslator('zh-CN')('transcriptTooLarge.download')).toBe(
      '下载会话记录',
    );
    expect(
      getTranslator('zh-CN')('transcriptTooLarge.reopenFailed', {
        reason: 'boom',
      }),
    ).toBe('重新打开失败：boom');
    expect(
      getTranslator('en')('transcriptTooLarge.downloadFailed', {
        reason: 'boom',
      }),
    ).toBe('Download failed: boom');
  });
});
