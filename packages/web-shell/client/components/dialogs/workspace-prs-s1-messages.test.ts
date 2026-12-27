/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { WEB_SHELL_LANGUAGES, getTranslator, loadLanguage } from '../../i18n';
import * as messagesReal from './workspace-prs-s1-messages';
import * as messagesStub from './workspace-prs-s1-messages.transcript-stub';

const CONFIG_PATH = resolve(import.meta.dirname, '../../../vite.lib.config.ts');
const MODULE = './client/components/dialogs/workspace-prs-s1-messages.ts';
const STUB =
  './client/components/dialogs/workspace-prs-s1-messages.transcript-stub.ts';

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

describe('workspace-prs-s1-messages', () => {
  it('keeps the transcript stub exports aligned with the real module', () => {
    expect(Object.keys(messagesStub).sort()).toEqual(
      Object.keys(messagesReal).sort(),
    );
    for (const value of Object.values(messagesStub)) {
      expect(value).toEqual({});
    }
    expect(transcriptStubPairs().filter(([from]) => from === MODULE)).toEqual([
      [MODULE, STUB],
    ]);
  });

  it('provides complete key parity and localized translations across all 5 locales', () => {
    const enKeys = Object.keys(
      messagesReal.WORKSPACE_PRS_S1_MESSAGES_EN,
    ).sort();
    expect(enKeys).toEqual([
      'githubPrs.refresh',
      'githubPrs.refreshFailed',
      'githubPrs.refreshing',
      'githubPrs.retry',
      'githubPrs.updatedAt',
    ]);

    const catalogs = [
      ['zh-CN', messagesReal.WORKSPACE_PRS_S1_MESSAGES_ZH],
      ['zh-TW', messagesReal.WORKSPACE_PRS_S1_MESSAGES_ZH_TW],
      ['ru', messagesReal.WORKSPACE_PRS_S1_MESSAGES_RU],
      ['ar', messagesReal.WORKSPACE_PRS_S1_MESSAGES_AR],
      ['ja', messagesReal.WORKSPACE_PRS_S1_MESSAGES_JA],
    ] as const;

    for (const [locale, catalog] of catalogs) {
      expect({ locale, keys: Object.keys(catalog).sort() }).toEqual({
        locale,
        keys: enKeys,
      });
      for (const key of enKeys) {
        const entry = catalog[key];
        const enEntry = messagesReal.WORKSPACE_PRS_S1_MESSAGES_EN[key];
        const rendered =
          typeof entry === 'function' ? entry({ time: '2m ago' }) : entry;
        const renderedEn =
          typeof enEntry === 'function' ? enEntry({ time: '2m ago' }) : enEntry;
        expect(rendered).toBeTruthy();
        expect(rendered).not.toBe(renderedEn);
      }
    }
  });

  it('wires every key into every runtime language catalog', async () => {
    const expectedByLocale = {
      en: {
        refresh: 'Refresh',
        refreshing: 'Refreshing…',
        retry: 'Retry',
        updatedAt: 'Updated 2m ago',
        refreshFailed: 'Failed to refresh pull requests',
      },
      'zh-CN': {
        refresh: '刷新',
        refreshing: '正在刷新…',
        retry: '重试',
        updatedAt: '更新于 2m ago',
        refreshFailed: '刷新拉取请求失败',
      },
      'zh-TW': {
        refresh: '重新整理',
        refreshing: '正在重新整理…',
        retry: '重試',
        updatedAt: '更新於 2m ago',
        refreshFailed: '重新整理拉取請求失敗',
      },
      ru: {
        refresh: 'Обновить',
        refreshing: 'Обновление…',
        retry: 'Повторить',
        updatedAt: 'Обновлено 2m ago',
        refreshFailed: 'Не удалось обновить запросы на слияние',
      },
      ar: {
        refresh: 'تحديث',
        refreshing: 'جارٍ التحديث…',
        retry: 'إعادة المحاولة',
        updatedAt: 'تم التحديث 2m ago',
        refreshFailed: 'فشل تحديث طلبات السحب',
      },
      ja: {
        refresh: '更新',
        refreshing: '更新中…',
        retry: '再試行',
        updatedAt: '更新: 2m ago',
        refreshFailed: 'プルリクエストを更新できませんでした',
      },
    } as const;

    for (const language of WEB_SHELL_LANGUAGES) {
      await loadLanguage(language);
      const t = getTranslator(language);
      const expected = expectedByLocale[language];
      expect(t('githubPrs.refresh')).toBe(expected.refresh);
      expect(t('githubPrs.refreshing')).toBe(expected.refreshing);
      expect(t('githubPrs.retry')).toBe(expected.retry);
      expect(t('githubPrs.updatedAt', { time: '2m ago' })).toBe(
        expected.updatedAt,
      );
      expect(t('githubPrs.refreshFailed')).toBe(expected.refreshFailed);
    }
  });
});
