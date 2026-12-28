/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { arPlural, ruPlural } from '../../utils/plural.js';
import {
  MARKDOWN_TABLE_CONTROLS_MESSAGES_EN,
  type MarkdownTableControlsMessageEntry,
} from './markdown-table-controls-messages.en.js';

type MessageEntry = MarkdownTableControlsMessageEntry;

export { MARKDOWN_TABLE_CONTROLS_MESSAGES_EN };

/**
 * Non-English messages for enhanced Markdown table toolbar controls. Replaced
 * with `markdown-table-controls-messages.transcript-stub.ts` during
 * `--mode transcript` builds so static `/export html` bundles stay lean; that
 * stub keeps the English fallback so no lookup renders as a raw key.
 */
export const MARKDOWN_TABLE_CONTROLS_MESSAGES_ZH: Record<string, MessageEntry> =
  {
    'markdownTable.controls.clearAllFilters': '清除全部筛选',
    'markdownTable.controls.clearAllFiltersAria': (v) =>
      `清除全部 ${v?.['count'] ?? 0} 个筛选`,
    'markdownTable.controls.searchPlaceholder': '搜索表格…',
    'markdownTable.controls.searchLabel': '搜索表格',
    'markdownTable.controls.clearSearch': '清除表格搜索',
    'markdownTable.controls.emptySearch': '没有符合搜索条件的行。',
  };

export const MARKDOWN_TABLE_CONTROLS_MESSAGES_ZH_TW: Record<
  string,
  MessageEntry
> = {
  'markdownTable.controls.clearAllFilters': '清除全部篩選',
  'markdownTable.controls.clearAllFiltersAria': (v) =>
    `清除全部 ${v?.['count'] ?? 0} 個篩選`,
  'markdownTable.controls.searchPlaceholder': '搜尋表格…',
  'markdownTable.controls.searchLabel': '搜尋表格',
  'markdownTable.controls.clearSearch': '清除表格搜尋',
  'markdownTable.controls.emptySearch': '沒有符合搜尋條件的行。',
};

export const MARKDOWN_TABLE_CONTROLS_MESSAGES_RU: Record<string, MessageEntry> =
  {
    'markdownTable.controls.clearAllFilters': 'Сбросить все фильтры',
    'markdownTable.controls.clearAllFiltersAria': (v) =>
      `Сбросить ${v?.['count'] ?? 0} ${ruPlural(
        v?.['count'],
        'активный фильтр',
        'активных фильтра',
        'активных фильтров',
      )}`,
    'markdownTable.controls.searchPlaceholder': 'Поиск по таблице…',
    'markdownTable.controls.searchLabel': 'Поиск по таблице',
    'markdownTable.controls.clearSearch': 'Очистить поиск по таблице',
    'markdownTable.controls.emptySearch': 'Нет строк, соответствующих поиску.',
  };

export const MARKDOWN_TABLE_CONTROLS_MESSAGES_AR: Record<string, MessageEntry> =
  {
    'markdownTable.controls.clearAllFilters': 'مسح كل التصفية',
    'markdownTable.controls.clearAllFiltersAria': (v) =>
      arPlural(
        v?.['count'],
        'مسح 0 مرشحات نشطة',
        'مسح مرشح نشط واحد',
        'مسح مرشحين نشطين',
        `مسح ${v?.['count']} مرشحات نشطة`,
        `مسح ${v?.['count']} مرشحًا نشطًا`,
        `مسح ${v?.['count']} مرشح نشط`,
      ),
    'markdownTable.controls.searchPlaceholder': 'ابحث في الجدول…',
    'markdownTable.controls.searchLabel': 'البحث في الجدول',
    'markdownTable.controls.clearSearch': 'مسح البحث في الجدول',
    'markdownTable.controls.emptySearch': 'لا توجد صفوف تطابق البحث.',
  };

export const MARKDOWN_TABLE_CONTROLS_MESSAGES_JA: Record<string, MessageEntry> =
  {
    'markdownTable.controls.clearAllFilters': 'すべてのフィルターをクリア',
    'markdownTable.controls.clearAllFiltersAria': (v) =>
      `アクティブなフィルターを ${v?.['count'] ?? 0} 件クリア`,
    'markdownTable.controls.searchPlaceholder': 'テーブルを検索…',
    'markdownTable.controls.searchLabel': 'テーブルを検索',
    'markdownTable.controls.clearSearch': 'テーブル検索をクリア',
    'markdownTable.controls.emptySearch': '検索に一致する行はありません。',
  };
