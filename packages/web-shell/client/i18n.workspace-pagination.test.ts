/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { getTranslator } from './i18n';
import { SIMPLIFIED_ONLY_GLYPHS } from './test/zh-tw-glyphs';
import * as workspacePaginationStub from './components/sidebar/workspace-pagination-messages.transcript-stub';
import { WORKSPACE_PAGINATION_MESSAGES_EN } from './components/sidebar/workspace-pagination-messages';

describe('workspace pagination catalog parity', () => {
  it('ships every workspace pagination key in all five locales and keeps the transcript stub empty', () => {
    const keys = Object.keys(WORKSPACE_PAGINATION_MESSAGES_EN);
    expect(keys).toEqual([
      'sidebar.loadMoreSessions',
      'sidebar.loadingMoreSessions',
      'sidebar.loadMoreFailed',
    ]);
    expect(workspacePaginationStub.WORKSPACE_PAGINATION_MESSAGES_EN).toEqual(
      {},
    );
    expect(workspacePaginationStub.WORKSPACE_PAGINATION_MESSAGES_ZH).toEqual(
      {},
    );
    expect(workspacePaginationStub.WORKSPACE_PAGINATION_MESSAGES_ZH_TW).toEqual(
      {},
    );
    expect(workspacePaginationStub.WORKSPACE_PAGINATION_MESSAGES_RU).toEqual(
      {},
    );
    expect(workspacePaginationStub.WORKSPACE_PAGINATION_MESSAGES_AR).toEqual(
      {},
    );
    expect(workspacePaginationStub.WORKSPACE_PAGINATION_MESSAGES_JA).toEqual(
      {},
    );

    for (const key of keys) {
      const en = getTranslator('en')(key);
      expect(en).not.toBe(key);
      expect(en.trim().length).toBeGreaterThan(0);
      for (const language of ['zh-CN', 'zh-TW', 'ru', 'ar', 'ja'] as const) {
        const translated = getTranslator(language)(key);
        expect(translated).not.toBe(key);
        expect(translated).not.toBe(en);
        expect(translated.trim().length).toBeGreaterThan(0);
        if (language === 'zh-TW') {
          expect(`${key}: ${translated}`).not.toMatch(SIMPLIFIED_ONLY_GLYPHS);
        }
      }
    }
  });
});
