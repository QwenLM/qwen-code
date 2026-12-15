/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import * as realMessages from './workspace-prs-s3-messages';
import * as stubMessages from './workspace-prs-s3-messages.transcript-stub';

const SAMPLE_VARS: Record<string, string | number> = {
  number: 42,
  count: 3,
  shown: 2,
  total: 5,
  sha: 'abcdef1',
};

const SIMPLIFIED_ONLY_GLYPHS =
  /[这个们为与无从时后会动发关设请处显运检错败试览页录复删档选闭并载仅]/;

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
    expect(viteLibConfig).toContain('workspace-prs-s3-messages');
    expect(viteLibConfig).toContain(
      'workspace-prs-s3-messages.transcript-stub',
    );
  });
});
