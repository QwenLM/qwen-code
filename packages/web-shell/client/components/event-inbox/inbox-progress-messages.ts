/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

const labels: Record<string, [string, string, string, string, string, string]> =
  {
    proposed: [
      'Proposal awaiting decision',
      '提案待决策',
      '提案待決策',
      'Предложение ждёт решения',
      'مقترح بانتظار القرار',
      '提案は判断待ち',
    ],
    updated: [
      'Updated',
      '更新于',
      '更新於',
      'Обновлено',
      'آخر تحديث',
      '更新日時',
    ],
    created: [
      'Created',
      '创建于',
      '建立於',
      'Создано',
      'تاريخ الإنشاء',
      '作成日時',
    ],
    handler: [
      'Accepted by session',
      '接管会话',
      '接手工作階段',
      'Принято сеансом',
      'قبلت المهمة الجلسة',
      'セッションが引き継ぎ',
    ],
    unknown: [
      'Delivery uncertain. Check the session before taking action.',
      '投递结果不明，请先核对会话。',
      '投遞結果不明，請先核對工作階段。',
      'Доставка не подтверждена. Сначала проверьте сеанс.',
      'التسليم غير مؤكد. تحقّق من الجلسة أولًا.',
      '配信結果が不明です。操作する前にセッションを確認してください。',
    ],
    receipt: [
      'Delivery confirmed',
      '已确认投递',
      '已確認投遞',
      'Доставка подтверждена',
      'تم تأكيد التسليم',
      '配信を確認済み',
    ],
    notDelivered: [
      'Not delivered',
      '未投递',
      '未投遞',
      'Не доставлено',
      'لم يتم التسليم',
      '未配信',
    ],
    dispatchFailed: [
      'Dispatch failed',
      '派发失败',
      '派送失敗',
      'Отправка не удалась',
      'فشل الإرسال',
      '配信に失敗',
    ],
  };

export function progressMessages(index: number) {
  return Object.fromEntries(
    Object.entries(labels).map(([key, translations]) => [
      `eventInbox.progress.${key}`,
      translations[index],
    ]),
  );
}
