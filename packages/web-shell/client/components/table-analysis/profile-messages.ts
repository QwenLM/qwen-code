/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { WebShellLanguage } from '../../i18n-language';

export const profileMessages = {
  en: {
    title: 'Column statistics & quality',
    column: 'Column',
    sample: 'Sample',
    blank: 'Blank',
    distinct: 'Distinct (nonblank)',
    repeats: 'Repeats after first',
    numeric: 'Plottable numbers (of nonblank)',
    notApplicable: 'No nonblank values',
  },
  'zh-CN': {
    title: '列统计与数据质量',
    column: '统计列',
    sample: '样本',
    blank: '空白率',
    distinct: '不同值数（非空）',
    repeats: '重复次数（不含首次）',
    numeric: '可绘图数值占非空比例',
    notApplicable: '无非空值',
  },
  'zh-TW': {
    title: '欄統計與資料品質',
    column: '統計欄',
    sample: '樣本',
    blank: '空白率',
    distinct: '相異值數（非空白）',
    repeats: '重複次數（不含首次）',
    numeric: '可繪圖數值占非空白比例',
    notApplicable: '無非空白值',
  },
  ru: {
    title: 'Статистика и качество столбца',
    column: 'Столбец',
    sample: 'Выборка',
    blank: 'Пустые',
    distinct: 'Различные непустые',
    repeats: 'Повторы после первого',
    numeric: 'Числа для графика среди непустых',
    notApplicable: 'Нет непустых значений',
  },
  ar: {
    title: 'إحصاءات العمود وجودة البيانات',
    column: 'العمود',
    sample: 'العينة',
    blank: 'نسبة الخلايا الفارغة',
    distinct: 'القيم المختلفة غير الفارغة',
    repeats: 'التكرارات بعد المرة الأولى',
    numeric: 'أرقام قابلة للرسم من غير الفارغة',
    notApplicable: 'لا توجد قيم غير فارغة',
  },
  ja: {
    title: '列の統計とデータ品質',
    column: '対象列',
    sample: 'サンプル',
    blank: '空白率',
    distinct: '異なる値の数（空白を除く）',
    repeats: '重複回数（初回を除く）',
    numeric: '描画できる数値の割合（空白を除く）',
    notApplicable: '空白以外の値がありません',
  },
} satisfies Record<WebShellLanguage, Record<string, string>>;
