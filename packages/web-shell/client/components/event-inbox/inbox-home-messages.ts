/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

const labels: Record<string, [string, string, string, string, string, string]> =
  {
    decisions: [
      'Needs my decision',
      '待我决策',
      '待我決策',
      'Ждут моего решения',
      'بانتظار قراري',
      '判断が必要',
    ],
    processing: [
      'In progress',
      '处理中',
      '處理中',
      'В процессе',
      'قيد المعالجة',
      '進行中',
    ],
    events: [
      'All events',
      '全部事件',
      '全部事件',
      'Все события',
      'كل الأحداث',
      'すべてのイベント',
    ],
    filters: [
      'Filters',
      '筛选',
      '篩選',
      'Фильтры',
      'عوامل التصفية',
      'フィルター',
    ],
    reset: [
      'Clear filters',
      '清除筛选',
      '清除篩選',
      'Сбросить фильтры',
      'مسح عوامل التصفية',
      'フィルターをクリア',
    ],
    empty: [
      'No cases in this view',
      '此视图暂无任务',
      '此檢視暫無任務',
      'Здесь нет задач',
      'لا توجد مهام في هذا العرض',
      'このビューにケースはありません',
    ],
    attention: [
      'Needs human attention',
      '需人工关注',
      '需人工關注',
      'Требуют внимания',
      'تحتاج إلى تدخل بشري',
      '人間の対応が必要',
    ],
    watches: [
      'PR watch decisions',
      'PR 监控待人工决策',
      'PR 監控待人工決策',
      'Решения по отслеживаемым PR',
      'قرارات مراقبة طلبات السحب',
      'PR ウォッチの判断',
    ],
    loadFailed: [
      "Couldn't load decisions.",
      '无法加载待决策列表。',
      '無法載入待決策清單。',
      'Не удалось загрузить решения.',
      'تعذّر تحميل القرارات.',
      '判断を読み込めませんでした。',
    ],
    unavailable: [
      'Decisions are unavailable.',
      '待决策列表暂不可用。',
      '待決策清單暫不可用。',
      'Решения сейчас недоступны.',
      'القرارات غير متاحة.',
      '判断は現在利用できません。',
    ],
  };

export function homeMessages(index: number) {
  return Object.fromEntries(
    Object.entries(labels).map(([key, translations]) => [
      `eventInbox.home.${key}`,
      translations[index],
    ]),
  );
}
