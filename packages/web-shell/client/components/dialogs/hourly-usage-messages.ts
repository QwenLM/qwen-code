/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { WebShellLanguage } from '../../i18n';

export const hourlyUsageMessages = {
  en: {
    title: 'Hourly usage',
    rows: 'Hourly details',
    hour: 'Hour',
    current: 'Current hour',
    future: 'Future',
    skipped: 'Skipped hour',
    partial: 'Partial history: only usage attributable to an hour is included.',
  },
  'zh-CN': {
    title: '每小时用量',
    rows: '小时明细',
    hour: '时段',
    current: '当前小时',
    future: '尚未到达',
    skipped: '跳过的小时',
    partial: '历史数据不完整，仅统计可归属到具体小时的用量。',
  },
  'zh-TW': {
    title: '每小時用量',
    rows: '小時明細',
    hour: '時段',
    current: '目前小時',
    future: '尚未到達',
    skipped: '跳過的小時',
    partial: '歷史資料不完整，僅統計可歸屬到具體小時的用量。',
  },
  ru: {
    title: 'Расход по часам',
    rows: 'Данные по часам',
    hour: 'Час',
    current: 'Текущий час',
    future: 'Будущий час',
    skipped: 'Пропущенный час',
    partial: 'История неполная: учтён только расход с известным часом.',
  },
  ar: {
    title: 'الاستخدام بالساعة',
    rows: 'تفاصيل الساعات',
    hour: 'الساعة',
    current: 'الساعة الحالية',
    future: 'ساعة قادمة',
    skipped: 'ساعة تم تخطيها',
    partial: 'السجل غير مكتمل: يشمل فقط الاستخدام الذي يمكن تحديد ساعته.',
  },

  ja: {
    title: '時間別の使用量',
    rows: '時間別の詳細',
    hour: '時間',
    current: '現在の1時間',
    future: '今後',
    skipped: 'スキップされた時間',
    partial: '部分的な履歴: 各時間に帰属できる使用量のみが含まれます。',
  },
} satisfies Record<WebShellLanguage, Record<string, string>>;
