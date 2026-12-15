// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { getTranslator, loadLanguage, type WebShellLanguage } from '../../i18n';
import { SIMPLIFIED_ONLY_GLYPHS } from '../../test/zh-tw-glyphs';
import {
  TRIAGE_MESSAGES_AR,
  TRIAGE_MESSAGES_EN,
  TRIAGE_MESSAGES_RU,
  TRIAGE_MESSAGES_ZH,
  TRIAGE_MESSAGES_ZH_TW,
} from './triage-messages';
import * as STUB from './triage-messages.transcript-stub';
import { ATTENTION_ITEM_KINDS, PR_TRIAGE_BUCKETS } from './triage-model';

const SAMPLE_VARS: Record<string, string | number> = {
  done: 2,
  total: 5,
  current: 1,
  count: 3,
  number: 42,
  branch: 'feat/demo',
  session: 'Demo task',
  path: '/tmp/wt-demo',
  reason: 'busy',
  label: 'Approval',
};

describe('triage-messages i18n parity & transcript stub', () => {
  const enKeys = Object.keys(TRIAGE_MESSAGES_EN).sort();

  it('defines matching key sets across all five locales', () => {
    expect(enKeys.length).toBeGreaterThan(40);
    expect(Object.keys(TRIAGE_MESSAGES_ZH).sort()).toEqual(enKeys);
    expect(Object.keys(TRIAGE_MESSAGES_ZH_TW).sort()).toEqual(enKeys);
    expect(Object.keys(TRIAGE_MESSAGES_RU).sort()).toEqual(enKeys);
    expect(Object.keys(TRIAGE_MESSAGES_AR).sort()).toEqual(enKeys);
  });

  it('translates every triage key cleanly across en, zh-CN, zh-TW, ru, ar', async () => {
    const locales: WebShellLanguage[] = ['en', 'zh-CN', 'zh-TW', 'ru', 'ar'];
    for (const locale of locales) {
      await loadLanguage(locale);
    }
    const tEn = getTranslator('en');
    for (const locale of ['zh-CN', 'zh-TW', 'ru', 'ar'] as const) {
      const tLoc = getTranslator(locale);
      for (const key of enKeys) {
        const enText = tEn(key, SAMPLE_VARS);
        const locText = tLoc(key, SAMPLE_VARS);
        expect(enText, `${key} in en`).not.toBe(key);
        expect(locText, `${key} in ${locale}`).not.toBe(key);
        expect(
          locText.trim().length,
          `${key} non-empty in ${locale}`,
        ).toBeGreaterThan(0);
        expect(
          locText,
          `${key} in ${locale} should be localized rather than identical to en`,
        ).not.toBe(enText);
      }
    }
  });

  it('contains zero Simplified-only Han glyphs in zh-TW', async () => {
    await loadLanguage('zh-TW');
    const tTw = getTranslator('zh-TW');
    for (const key of enKeys) {
      const rendered = tTw(key, SAMPLE_VARS);
      const match = rendered.match(SIMPLIFIED_ONLY_GLYPHS);
      expect(
        match,
        `${key} in zh-TW contained Simplified-only glyph "${match?.[0] ?? ''}" in "${rendered}"`,
      ).toBeNull();
    }
  });

  it('exports empty objects from the transcript stub so triage copy contributes no bytes to the transcript entry', () => {
    expect(STUB.TRIAGE_MESSAGES_EN).toEqual({});
    expect(STUB.TRIAGE_MESSAGES_ZH).toEqual({});
    expect(STUB.TRIAGE_MESSAGES_ZH_TW).toEqual({});
    expect(STUB.TRIAGE_MESSAGES_RU).toEqual({});
    expect(STUB.TRIAGE_MESSAGES_AR).toEqual({});
  });

  it('resolves every static i18n key referenced in triage TSX components', async () => {
    await loadLanguage('zh-CN');
    const tEn = getTranslator('en');
    const tZh = getTranslator('zh-CN');
    const dir = import.meta.dirname;
    const tsxFiles = readdirSync(dir).filter(
      (name) => name.endsWith('.tsx') && !name.includes('.test.'),
    );
    const keyRe = /\bt\(\s*'([^']+)'/g;
    const referenced = new Set<string>();
    for (const file of tsxFiles) {
      const source = readFileSync(join(dir, file), 'utf8');
      for (const match of source.matchAll(keyRe)) {
        if (match[1]) referenced.add(match[1]);
      }
    }
    expect(referenced.size).toBeGreaterThan(20);
    for (const key of referenced) {
      expect(tEn(key, SAMPLE_VARS), `missing en key ${key}`).not.toBe(key);
      expect(tZh(key, SAMPLE_VARS), `missing zh-CN key ${key}`).not.toBe(key);
    }
  });

  it('resolves the template-built bucket and kind label families in every locale', async () => {
    // Bucket tabs and category chips build their keys from a template literal,
    // so the static scan above cannot see them.
    const dynamicKeys = [
      ...PR_TRIAGE_BUCKETS.map((bucket) => `triage.panel.bucket.${bucket}`),
      ...ATTENTION_ITEM_KINDS.map((kind) => `triage.attention.kind.${kind}`),
    ];
    expect(dynamicKeys).toHaveLength(
      PR_TRIAGE_BUCKETS.length + ATTENTION_ITEM_KINDS.length,
    );
    for (const locale of ['en', 'zh-CN', 'zh-TW', 'ru', 'ar'] as const) {
      await loadLanguage(locale);
      const t = getTranslator(locale);
      for (const key of dynamicKeys) {
        const rendered = t(key, SAMPLE_VARS);
        expect(rendered, `missing ${key} in ${locale}`).not.toBe(key);
        expect(rendered.trim().length).toBeGreaterThan(0);
      }
    }
  });
});
