/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { getTranslator } from '../../i18n';
import { SIMPLIFIED_ONLY_GLYPHS } from '../../test/zh-tw-glyphs';
import * as realMessages from './pr-discussion-messages';
import * as stubMessages from './pr-discussion-messages.transcript-stub';

describe('pr-discussion-messages locale parity & transcript stub', () => {
  it('ships every prDiscussion.* key across EN, ja, zh-CN, zh-TW, ru, and ar with zero simplified glyphs in zh-TW', () => {
    const keys = Object.keys(realMessages.PR_DISCUSSION_MESSAGES_EN);
    expect(keys.length).toBeGreaterThan(35);
    for (const key of keys) {
      expect(key.startsWith('prDiscussion.')).toBe(true);
      const vars = {
        number: 42,
        url: 'https://github.com/QwenLM/qwen-code/pull/42',
        location: 'src/a.ts:10',
        sha: '16cf5e3',
        reportSha: 'deadbee',
        headSha: '16cf5e3',
        shown: 20,
        total: 25,
        count: 3,
        item: 'src/a.ts:10',
        value: 'Critical',
        author: 'alice',
      };
      const en = getTranslator('en')(key, vars);
      expect(en).not.toBe(key);
      for (const lang of ['ja', 'zh-CN', 'zh-TW', 'ru', 'ar'] as const) {
        const translated = getTranslator(lang)(key, vars);
        expect(translated, `${lang}:${key}`).not.toBe(key);
        expect(translated, `${lang}:${key}`).not.toBe(en);
        if (lang === 'zh-TW') {
          expect(`${key}: ${translated}`).not.toMatch(SIMPLIFIED_ONLY_GLYPHS);
        }
      }
    }
  });

  it('satisfies WCAG 2.5.3 Label in Name for inspect, open-on-GitHub, and prefill accessible names across all six locales', () => {
    for (const lang of ['en', 'ja', 'zh-CN', 'zh-TW', 'ru', 'ar'] as const) {
      const t = getTranslator(lang);
      const inspectVisible = t('prDiscussion.inspect');
      expect(t('prDiscussion.inspectAriaLabel', { number: 42 })).toContain(
        inspectVisible,
      );
      const openVisible = t('prDiscussion.openOnGitHub');
      expect(
        t('prDiscussion.openOnGitHubItem', { item: 'src/a.ts:10' }),
      ).toContain(openVisible);
      const prefillVisible = t('prDiscussion.prefill.button');
      expect(
        t('prDiscussion.prefill.buttonItem', { item: 'src/a.ts:10' }),
      ).toContain(prefillVisible);
    }
  });

  it('routes the Arabic comment count through CLDR arPlural forms', () => {
    const t = getTranslator('ar');
    const two = t('prDiscussion.threads.commentCount', { count: 2 });
    const fifteen = t('prDiscussion.threads.commentCount', { count: 15 });
    const three = t('prDiscussion.threads.commentCount', { count: 3 });
    expect(two).not.toBe(three);
    expect(fifteen).not.toBe(three);
    expect(two).toContain('تعليقان');
    expect(fifteen).toContain('تعليقاً');
  });

  it('transcript stub exports the exact same empty catalog symbols as the real module', () => {
    expect(Object.keys(stubMessages).sort()).toEqual(
      Object.keys(realMessages).sort(),
    );
    for (const value of Object.values(stubMessages)) {
      expect(value).toEqual({});
    }
  });
});
