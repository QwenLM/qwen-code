/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { WebShellLanguage } from '../../i18n-language';

export const quickActionMessages = {
  en: {
    title: 'Draft a question about this sample',
    limits:
      'Suggestions use up to 100 rows × 20 columns. Only the first 5 rows of the indicated columns are attached.',
    scope: 'Use only the attached preview',
    missing: [
      'Blanks',
      'Which values are missing and how might this affect analysis?',
    ],
    trend: ['Trend', 'How does the measure change over time?'],
    rank: [
      'Ranking',
      'How do categories rank by the measure? State the aggregation used.',
    ],
    share: [
      'Shares',
      'If the measure is additive, what share does each category represent?',
    ],
    outliers: [
      'Outliers',
      'Are there possible outliers? Explain the evidence and limitations.',
    ],
  },
  'zh-CN': {
    title: '基于样本起草问题',
    limits: '推荐最多依据前 100 行 × 20 列，仅引用所示列的前 5 行。',
    scope: '仅依据所附预览',
    missing: ['缺失', '哪些值缺失？这可能如何影响分析？'],
    trend: ['趋势', '指标随时间如何变化？'],
    rank: ['排名', '各类别按指标如何排名？请说明聚合方式。'],
    share: ['占比', '若指标可加，各类别占比是多少？'],
    outliers: ['异常', '是否存在潜在异常值？请说明依据和局限。'],
  },
  'zh-TW': {
    title: '根據樣本草擬問題',
    limits: '推薦最多依據前 100 列 × 20 欄，僅引用所示欄的前 5 列。',
    scope: '僅根據所附預覽',
    missing: ['缺漏', '哪些值缺漏？可能如何影響分析？'],
    trend: ['趨勢', '指標隨時間如何變化？'],
    rank: ['排名', '各類別按指標如何排名？請說明彙總方式。'],
    share: ['占比', '若指標可相加，各類別占比是多少？'],
    outliers: ['異常', '是否有潛在異常值？請說明依據和限制。'],
  },
  ru: {
    title: 'Черновик вопроса по выборке',
    limits:
      'Для подсказок — до 100 строк × 20 столбцов. Прилагаются только первые 5 строк указанных столбцов.',
    scope: 'Используй только приложенный фрагмент',
    missing: [
      'Пропуски',
      'Какие значения пропущены и как это влияет на анализ?',
    ],
    trend: ['Динамика', 'Как меняется показатель со временем?'],
    rank: [
      'Рейтинг',
      'Как ранжируются категории по показателю? Укажи способ агрегации.',
    ],
    share: ['Доли', 'Если показатель аддитивен, какова доля каждой категории?'],
    outliers: [
      'Выбросы',
      'Есть ли возможные выбросы? Объясни основания и ограничения.',
    ],
  },
  ar: {
    title: 'صياغة سؤال حول العينة',
    limits:
      'تستند الاقتراحات إلى أول 100 صف × 20 عمودًا كحد أقصى. تُرفق أول 5 صفوف فقط من الأعمدة المحددة.',
    scope: 'استخدم المعاينة المرفقة فقط',
    missing: ['القيم المفقودة', 'ما القيم المفقودة وكيف قد تؤثر على التحليل؟'],
    trend: ['الاتجاه', 'كيف يتغير المؤشر بمرور الوقت؟'],
    rank: ['الترتيب', 'ما ترتيب الفئات حسب المؤشر؟ وضّح طريقة التجميع.'],
    share: ['النسب', 'إذا أمكن جمع القيم، فما حصة كل فئة؟'],
    outliers: ['القيم الشاذة', 'هل توجد قيم شاذة محتملة؟ وضّح الأدلة والقيود.'],
  },
  ja: {
    title: 'サンプルについて質問を下書き',
    limits:
      '提案は先頭の最大 100 行 × 20 列に基づきます。添付は表示列の先頭 5 行のみです。',
    scope: '添付のプレビューのみを使用',
    missing: ['欠損', 'どの値が欠損し、分析にどう影響しますか？'],
    trend: ['傾向', '指標は時間とともにどう変化しますか？'],
    rank: ['順位', '指標別のカテゴリ順位と集計方法を教えてください。'],
    share: ['構成比', '指標が加算可能なら各カテゴリの割合は？'],
    outliers: [
      '外れ値',
      '外れ値の候補はありますか？根拠と限界を説明してください。',
    ],
  },
} as const satisfies Record<
  WebShellLanguage,
  Record<string, string | readonly [string, string]>
>;
