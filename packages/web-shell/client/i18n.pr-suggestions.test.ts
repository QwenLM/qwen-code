/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import { getTranslator, WEB_SHELL_LANGUAGES } from './i18n';

const kinds = [
  'conflict',
  'ci',
  'review',
  'changes',
  'comment',
  'all',
  'analyze',
  'deep',
];
const url = 'https://github.com/example/repo/pull/123';
const wording = {
  en: ['push', 'Read only', 'Do not merge the PR or post comments'],
  'zh-CN': ['推送', '只读', '不要合并 PR 或发表评论'],
  'zh-TW': ['推送', '唯讀', '不要合併 PR 或發表留言'],
  ru: ['запушить', 'Только чтение', 'Не вливай PR и не публикуй комментарии'],
  ar: ['الدفع', 'للقراءة فقط', 'لا تدمج طلب السحب ولا تنشر تعليقات'],
};

describe('PR smart suggestions', () => {
  it.each(WEB_SHELL_LANGUAGES)(
    'localizes labels and scopes prompts in %s',
    async (language) => {
      const { lazyCatalogs } =
        await vi.importActual<typeof import('./i18n-catalogs.js')>(
          './i18n-catalogs.js',
        );
      const catalog = await lazyCatalogs.get(language)?.();
      const t = getTranslator(language);
      const [push, readOnly, guard] = wording[language];
      const labels = new Set<string>();
      const prompts = new Set<string>();
      for (const kind of kinds) {
        const key = `prSuggestion.${kind}`;
        const promptKey = `${key}Prompt`;
        if (language !== 'en') {
          expect(catalog).toHaveProperty([key]);
          expect(catalog).toHaveProperty([promptKey]);
        }
        const label = t(key, { number: 123 });
        const prompt = t(promptKey, { url });
        const extra = {
          number: 456,
          url,
          title: 'untrusted',
          comment: 'untrusted',
        };
        expect(label).toContain('PR #123');
        expect(t(key, extra)).toBe(label.replace('#123', '#456'));
        expect(prompt.split(url)).toHaveLength(2);
        expect(t(promptKey, extra)).toBe(prompt);
        if (kind === 'comment' || kind === 'analyze') {
          expect(label).not.toContain(push);
          expect(prompt).toContain(readOnly);
        } else {
          expect(label).toContain(push);
          expect(prompt).toContain(guard);
        }
        labels.add(label);
        prompts.add(prompt);
      }
      expect(labels.size).toBe(kinds.length);
      expect(prompts.size).toBe(kinds.length);
    },
  );
});
