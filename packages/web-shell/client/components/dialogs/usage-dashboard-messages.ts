/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { WebShellLanguage } from '../../i18n';

// Keep the interactive day controls out of the transcript renderer.
export const usageDashboardMessages = {
  en: {
    yesterday: 'Yesterday',
    date: 'Date',
    previousDay: 'Previous day',
    nextDay: 'Next day',
    history: 'Daily usage',
    cache: 'Cache',
  },
  'zh-CN': {
    yesterday: '昨日',
    date: '日期',
    previousDay: '前一天',
    nextDay: '后一天',
    history: '每日用量',
    cache: '缓存率',
  },
  'zh-TW': {
    yesterday: '昨日',
    date: '日期',
    previousDay: '前一天',
    nextDay: '後一天',
    history: '每日用量',
    cache: '快取率',
  },
  ru: {
    yesterday: 'Вчера',
    date: 'Дата',
    previousDay: 'Предыдущий день',
    nextDay: 'Следующий день',
    history: 'Расход по дням',
    cache: 'Кэш',
  },
  ar: {
    yesterday: 'أمس',
    date: 'التاريخ',
    previousDay: 'اليوم السابق',
    nextDay: 'اليوم التالي',
    history: 'الاستخدام اليومي',
    cache: 'التخزين المؤقت',
  },

  ja: {
    yesterday: '昨日',
    date: '日付',
    previousDay: '前日',
    nextDay: '翌日',
    history: '日次使用量',
    cache: 'キャッシュ',
  },
} satisfies Record<WebShellLanguage, Record<string, string>>;
