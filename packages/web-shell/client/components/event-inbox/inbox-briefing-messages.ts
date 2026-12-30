/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { arPlural, ruPlural } from '../../utils/plural.js';

type MessageEntry =
  | string
  | ((vars?: Record<string, string | number>) => string);

const labels: Record<
  string,
  [
    MessageEntry,
    MessageEntry,
    MessageEntry,
    MessageEntry,
    MessageEntry,
    MessageEntry,
  ]
> = {
  region: [
    'Inbox briefing',
    '收件箱增量简报',
    '收件匣增量簡報',
    'Сводка входящих',
    'ملخص الوارد',
    '受信トレイの更新概要',
  ],
  newCases: [
    (v) => {
      const count = Number(v?.['count'] ?? 0);
      return `${count} new ${count === 1 ? 'decision' : 'decisions'}`;
    },
    (v) => `新增 ${v?.['count'] ?? 0} 项待决策`,
    (v) => `新增 ${v?.['count'] ?? 0} 項待決策`,
    (v) => {
      const count = v?.['count'] ?? 0;
      return `${count} ${ruPlural(count, 'новое решение', 'новых решения', 'новых решений')}`;
    },
    (v) => {
      const count = v?.['count'] ?? 0;
      return `${count} ${arPlural(count, 'قرارات جديدة', 'قرار جديد', 'قراران جديدان', 'قرارات جديدة', 'قرارًا جديدًا', 'قرار جديد')}`;
    },
    (v) => `新規の判断 ${v?.['count'] ?? 0} 件`,
  ],
  activeCount: [
    (v) => `${v?.['count'] ?? 0} in progress`,
    (v) => `${v?.['count'] ?? 0} 项处理中`,
    (v) => `${v?.['count'] ?? 0} 項處理中`,
    (v) => `в работе: ${v?.['count'] ?? 0}`,
    (v) => `قيد المعالجة: ${v?.['count'] ?? 0}`,
    (v) => `進行中 ${v?.['count'] ?? 0} 件`,
  ],
  manualCount: [
    (v) => `${v?.['count'] ?? 0} needing attention`,
    (v) => `${v?.['count'] ?? 0} 项需人工关注`,
    (v) => `${v?.['count'] ?? 0} 項需人工關注`,
    (v) => `требуют внимания: ${v?.['count'] ?? 0}`,
    (v) => `تحتاج إلى انتباه: ${v?.['count'] ?? 0}`,
    (v) => `要対応 ${v?.['count'] ?? 0} 件`,
  ],
  more: [
    (v) => `+${v?.['count'] ?? 0} more`,
    (v) => `另有 ${v?.['count'] ?? 0} 项新增`,
    (v) => `另有 ${v?.['count'] ?? 0} 項新增`,
    (v) => `ещё ${v?.['count'] ?? 0}`,
    (v) => `${v?.['count'] ?? 0} إضافية`,
    (v) => `他 ${v?.['count'] ?? 0} 件`,
  ],
  dismiss: ['Dismiss', '已读', '已讀', 'Скрыть', 'إخفاء', '非表示'],
};

export function briefingMessages(index: number): Record<string, MessageEntry> {
  return Object.fromEntries(
    Object.entries(labels).map(([key, translations]) => [
      `eventInbox.briefing.${key}`,
      translations[index] ?? translations[0],
    ]),
  );
}
