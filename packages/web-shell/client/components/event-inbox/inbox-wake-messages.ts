/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

const labels: Record<string, [string, string, string, string, string, string]> =
  {
    later: [
      'Remind later',
      '稍后提醒',
      '稍後提醒',
      'Напомнить позже',
      'تذكير لاحقًا',
      '後で通知',
    ],
    change: [
      'Change reminder',
      '更改提醒',
      '變更提醒',
      'Изменить напоминание',
      'تغيير التذكير',
      'リマインダーを変更',
    ],
    wakeNow: [
      'Wake now',
      '立即唤醒',
      '立即喚醒',
      'Пробудить сейчас',
      'إيقاظ الآن',
      '今すぐ再表示',
    ],
    in30m: [
      'In 30 min',
      '30 分钟后',
      '30 分鐘後',
      'Через 30 мин',
      'بعد 30 دقيقة',
      '30 分後',
    ],
    in2h: [
      'In 2 hours',
      '2 小时后',
      '2 小時後',
      'Через 2 часа',
      'بعد ساعتين',
      '2 時間後',
    ],
    tomorrowMorning: [
      'Tomorrow morning',
      '明天上午',
      '明天上午',
      'Завтра утром',
      'صباح الغد',
      '明日の朝',
    ],
    sessionIdle: [
      'When session is idle',
      '原会话空闲时',
      '原工作階段閒置時',
      'Когда сеанс освободится',
      'عندما تصبح الجلسة خاملة',
      'セッションがアイドル状態になったら',
    ],
    nextUpdate: [
      'On next update',
      '收到更新时',
      '收到更新時',
      'При следующем обновлении',
      'عند التحديث التالي',
      '次回の更新時',
    ],
    customLabel: [
      'Custom time (up to 30 days)',
      '自定义时间（最多 30 天）',
      '自訂時間（最多 30 天）',
      'Своё время (до 30 дней)',
      'وقت مخصص (حتى 30 يومًا)',
      'カスタム時刻（最大 30 日）',
    ],
    customApply: [
      'Set reminder',
      '设定提醒',
      '設定提醒',
      'Установить',
      'تعيين التذكير',
      'リマインダーを設定',
    ],
    customInvalid: [
      'Choose a future time within 30 days.',
      '请选择 30 天以内的未来时间。',
      '請選取 30 天以內的未來時間。',
      'Выберите будущее время в пределах 30 дней.',
      'اختر وقتًا مستقبليًا خلال 30 يومًا.',
      '30 日以内の未来の時刻を選択してください。',
    ],
    activeUntil: [
      'Snoozed until',
      '已设提醒，到期唤醒',
      '已設提醒，到期喚醒',
      'Отложено до',
      'مؤجل حتى',
      '期限まで一時停止',
    ],
    activeSessionIdle: [
      'Waiting for session to become idle',
      '等待原会话空闲后唤醒',
      '等待原工作階段閒置後喚醒',
      'Ожидание освобождения сеанса',
      'بانتظار خمول الجلسة',
      'セッションのアイドル状態を待機中',
    ],
    activeCaseUpdated: [
      'Waiting for next update',
      '等待任务收到更新后唤醒',
      '等待任務收到更新後喚醒',
      'Ожидание следующего обновления',
      'بانتظار التحديث التالي',
      '次回の更新を待機中',
    ],
    earlyWakeNote: [
      'Local reminder only. Wakes early if the case changes.',
      '仅本地提醒；任务有新修订或事件更新时会自动提前唤醒。',
      '僅為本機提醒；任務有新修訂或事件更新時會自動提前喚醒。',
      'Только локальное напоминание. Пробудится раньше при изменении задачи.',
      'تذكير محلي فقط. يستيقظ مبكرًا عند تغيّر المهمة.',
      'ローカルリマインダーのみ。ケースが変更されると早めに再表示されます。',
    ],
    snoozedSection: [
      'Snoozed locally',
      '本地稍后处理',
      '本機稍後處理',
      'Локально отложенные',
      'مؤجلة محليًا',
      'ローカルで延期',
    ],
  };

export function wakeMessages(index: number) {
  return Object.fromEntries(
    Object.entries(labels).map(([key, translations]) => [
      `eventInbox.wake.${key}`,
      translations[index],
    ]),
  );
}
