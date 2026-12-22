/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

const labels: Record<string, [string, string, string, string, string]> = {
  decisions: [
    'Needs my decision',
    '待我决策',
    '待我決策',
    'Ждут моего решения',
    'بانتظار قراري',
  ],
  processing: ['In progress', '处理中', '處理中', 'В процессе', 'قيد المعالجة'],
  events: ['All events', '全部事件', '全部事件', 'Все события', 'كل الأحداث'],
  filters: ['Filters', '筛选', '篩選', 'Фильтры', 'عوامل التصفية'],
  reset: [
    'Clear filters',
    '清除筛选',
    '清除篩選',
    'Сбросить фильтры',
    'مسح عوامل التصفية',
  ],
  empty: [
    'No cases in this view',
    '此视图暂无任务',
    '此檢視暫無任務',
    'Здесь нет задач',
    'لا توجد مهام في هذا العرض',
  ],
  attention: [
    'Needs human attention',
    '需人工关注',
    '需人工關注',
    'Требуют внимания',
    'تحتاج إلى تدخل بشري',
  ],
  watches: [
    'PR watch decisions',
    'PR 监控待人工决策',
    'PR 監控待人工決策',
    'Решения по отслеживаемым PR',
    'قرارات مراقبة طلبات السحب',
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
