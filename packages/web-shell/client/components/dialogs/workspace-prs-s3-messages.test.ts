/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { SIMPLIFIED_ONLY_GLYPHS } from '../../test/zh-tw-glyphs';
import * as realMessages from './workspace-prs-s3-messages';
import * as stubMessages from './workspace-prs-s3-messages.transcript-stub';

const SAMPLE_VARS: Record<string, string | number> = {
  number: 42,
  count: 3,
  shown: 2,
  total: 5,
  sha: 'abcdef1',
};

function evalEntry(
  entry: string | ((vars?: Record<string, string | number>) => string),
  vars: Record<string, string | number> = SAMPLE_VARS,
): string {
  return typeof entry === 'function' ? entry(vars) : entry;
}

describe('workspace-prs-s3-messages i18n pack', () => {
  it('defines identical keys across all 5 locales and translates every entry', () => {
    const enKeys = Object.keys(
      realMessages.WORKSPACE_PRS_S3_MESSAGES_EN,
    ).sort();
    expect(enKeys.length).toBeGreaterThan(0);

    const locales = [
      ['ZH', realMessages.WORKSPACE_PRS_S3_MESSAGES_ZH],
      ['ZH_TW', realMessages.WORKSPACE_PRS_S3_MESSAGES_ZH_TW],
      ['RU', realMessages.WORKSPACE_PRS_S3_MESSAGES_RU],
      ['AR', realMessages.WORKSPACE_PRS_S3_MESSAGES_AR],
      ['JA', realMessages.WORKSPACE_PRS_S3_MESSAGES_JA],
    ] as const;

    for (const [label, pack] of locales) {
      expect(Object.keys(pack).sort(), `${label} key parity`).toEqual(enKeys);
      for (const key of enKeys) {
        const en = evalEntry(realMessages.WORKSPACE_PRS_S3_MESSAGES_EN[key]!);
        const translated = evalEntry(pack[key]!);
        expect(translated.trim().length, `${label} ${key}`).toBeGreaterThan(0);
        expect(translated, `${label} ${key} untranslated`).not.toBe(en);
      }
    }
  });

  it('uses Traditional Chinese glyphs without Simplified leakage in zh-TW', () => {
    for (const [key, entry] of Object.entries(
      realMessages.WORKSPACE_PRS_S3_MESSAGES_ZH_TW,
    )) {
      const value = evalEntry(entry);
      expect(value, `zh-TW ${key}`).not.toMatch(SIMPLIFIED_ONLY_GLYPHS);
    }
  });

  it('produces valid Russian and Arabic plural forms across boundary counts', () => {
    const counts = [0, 1, 2, 3, 5, 11, 21];
    for (const key of [
      'githubPrDetail.files.count',
      'githubPrDetail.files.truncated',
    ] as const) {
      for (const count of counts) {
        const ru = evalEntry(realMessages.WORKSPACE_PRS_S3_MESSAGES_RU[key]!, {
          count,
        });
        const ar = evalEntry(realMessages.WORKSPACE_PRS_S3_MESSAGES_AR[key]!, {
          count,
        });
        expect(ru.trim().length, `ru ${key} (${count})`).toBeGreaterThan(0);
        expect(ar.trim().length, `ar ${key} (${count})`).toBeGreaterThan(0);
      }
    }
  });

  it('agrees the Russian truncation predicate with boundary counts', () => {
    const entry =
      realMessages.WORKSPACE_PRS_S3_MESSAGES_RU[
        'githubPrDetail.files.truncated'
      ]!;
    const render = (count: number) => evalEntry(entry, { count });
    expect(render(1)).toBe('Скрыт ещё 1 файл — откройте на GitHub');
    expect(render(2)).toBe('Скрыты ещё 2 файла — откройте на GitHub');
    expect(render(5)).toBe('Скрыто ещё 5 файлов — откройте на GitHub');
    expect(render(11)).toBe('Скрыто ещё 11 файлов — откройте на GitHub');
    expect(render(21)).toBe('Скрыт ещё 21 файл — откройте на GitHub');
    expect(render(22)).toBe('Скрыты ещё 22 файла — откройте на GitHub');
  });

  it('exports empty matching symbols from transcript-stub and registers in vite.lib.config.ts', () => {
    expect(Object.keys(stubMessages).sort()).toEqual(
      Object.keys(realMessages).sort(),
    );
    for (const value of Object.values(stubMessages)) {
      expect(value).toEqual({});
    }

    const dir = dirname(fileURLToPath(import.meta.url));
    const viteLibConfig = readFileSync(
      resolve(dir, '../../../vite.lib.config.ts'),
      'utf8',
    );
    const body = viteLibConfig.slice(
      viteLibConfig.indexOf('const TRANSCRIPT_STUBS = new Map('),
      viteLibConfig.indexOf(
        '\n);',
        viteLibConfig.indexOf('const TRANSCRIPT_STUBS = new Map('),
      ),
    );
    const pairs: string[][] = [];
    for (const match of body.matchAll(/\[\s*'([^']+)',\s*'([^']+)',?\s*\]/g)) {
      pairs.push([match[1]!, match[2]!]);
    }
    expect(pairs).toContainEqual([
      './client/components/dialogs/workspace-prs-s3-messages.ts',
      './client/components/dialogs/workspace-prs-s3-messages.transcript-stub.ts',
    ]);
  });
});
