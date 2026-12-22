/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

const labels: Record<string, [string, string, string, string, string]> = {
  cases: ['Cases', '任务', '任務', 'Задачи', 'المهام'],
  settings: ['Settings', '设置', '設定', 'Настройки', 'الإعدادات'],
  manual: ['Manual', '手动', '手動', 'Вручную', 'يدوي'],
  events: ['Raw events', '原始事件', '原始事件', 'События', 'الأحداث الأصلية'],
  awaiting_user: [
    'Needs decision',
    '待决策',
    '待決策',
    'Ждут решения',
    'بانتظار القرار',
  ],
  running: ['Running', '处理中', '處理中', 'В работе', 'قيد التنفيذ'],
  completed: ['Completed', '已完成', '已完成', 'Завершено', 'مكتملة'],
  pending: ['Pending', '待处理', '待處理', 'В ожидании', 'معلقة'],
  analyzing: ['Analyzing', '分析中', '分析中', 'Анализ', 'قيد التحليل'],
  ready: ['Ready', '就绪', '就緒', 'Готово', 'جاهزة'],
  dispatching: ['Dispatching', '派发中', '派發中', 'Отправка', 'قيد الإرسال'],
  verifying: ['Verifying', '验证中', '驗證中', 'Проверка', 'قيد التحقق'],
  deferred: ['Deferred', '已延后', '已延後', 'Отложено', 'مؤجلة'],
  cancelled: ['Cancelled', '已取消', '已取消', 'Отменено', 'ملغاة'],
  queued: ['Queued', '排队', '排隊', 'В очереди', 'في الانتظار'],
  calls: [
    'Calls/h',
    '近一小时调用',
    '近一小時呼叫',
    'Вызовов за час',
    'استدعاءات آخر ساعة',
  ],
  created: [
    'New sessions/day',
    '近一天新建',
    '近一天新增',
    'Сеансов за сутки',
    'جلسات آخر يوم',
  ],
  pause: ['Pause', '暂停', '暫停', 'Приостановить', 'إيقاف مؤقت'],
  failed: [
    'Request failed. Refresh to check the current state.',
    '请求失败，请刷新核对当前状态。',
    '請求失敗，請重新整理確認目前狀態。',
    'Ошибка запроса. Обновите состояние.',
    'فشل الطلب. حدّث للتحقق من الحالة.',
  ],
  conflict: [
    'Changed elsewhere. Review the latest state before deciding.',
    '状态已变更，请核对最新内容后重新决定。',
    '狀態已變更，請核對最新內容後重新決定。',
    'Состояние изменилось. Проверьте его перед решением.',
    'تغيّرت الحالة. راجعها قبل اتخاذ القرار.',
  ],
  staleEvents: [
    'Event versions changed. Refresh the evidence before previewing.',
    '事件版本已变化，请刷新事件依据后再预览。',
    '事件版本已變更，請重新整理事件依據後再預覽。',
    'Версии событий изменились. Обновите данные перед предпросмотром.',
    'تغيّرت إصدارات الأحداث. حدّث الأدلة قبل المعاينة.',
  ],
  staleManual: [
    'Event versions changed. Switch to Manual and run analysis again; your draft is kept.',
    '事件版本已变化，请切换到手动重新分析，当前草稿会保留。',
    '事件版本已變更，請切換到手動重新分析，目前草稿會保留。',
    'Версии событий изменились. Переключитесь на ручной режим и запустите анализ снова; черновик сохранится.',
    'تغيّرت إصدارات الأحداث. انتقل إلى الوضع اليدوي وأعد التحليل؛ ستبقى مسودتك محفوظة.',
  ],
  retry: ['Retry', '重试', '重試', 'Повторить', 'إعادة المحاولة'],
  unconfirmed: [
    'Delivery is unconfirmed. Confirm the dispatch result before retrying or redirecting.',
    '派发结果尚未确认，请先确认回执后再重试或改派。',
    '派發結果尚未確認，請先確認回執後再重試或改派。',
    'Доставка не подтверждена. Подтвердите результат перед повтором или переназначением.',
    'لم يتم تأكيد الإرسال. أكّد النتيجة قبل إعادة المحاولة أو إعادة التوجيه.',
  ],
  saved: [
    'Settings saved',
    '设置已保存',
    '設定已儲存',
    'Сохранено',
    'تم حفظ الإعدادات',
  ],
  evidence: [
    'Event versions',
    '事件版本',
    '事件版本',
    'Версии событий',
    'إصدارات الأحداث',
  ],
  select: [
    'Open a case or run manual analysis to preview.',
    '请打开任务或手动分析后预览。',
    '請開啟任務或手動分析後預覽。',
    'Для просмотра откройте задачу или выполните ручной анализ.',
    'افتح مهمة أو حلّل يدويًا للمعاينة.',
  ],
  empty: [
    'No matches',
    '暂无匹配',
    '暫無符合項目',
    'Нет совпадений',
    'لا توجد نتائج',
  ],
  accept: ['Approve', '批准', '核准', 'Одобрить', 'موافقة'],
  reject: ['Reject', '拒绝', '拒絕', 'Отклонить', 'رفض'],
  defer: ['Defer', '延后', '延後', 'Отложить', 'تأجيل'],
  cancel: [
    'Cancel case',
    '取消任务',
    '取消任務',
    'Отменить задачу',
    'إلغاء المهمة',
  ],
  session: [
    'Target session ID',
    '目标会话 ID',
    '目標工作階段 ID',
    'ID целевого сеанса',
    'معرّف الجلسة الهدف',
  ],
  redirect: [
    'Redirect and replan',
    '改派并重新规划',
    '改派並重新規劃',
    'Сменить сеанс и перепланировать',
    'إعادة التوجيه والتخطيط',
  ],
  history: ['History', '历史', '歷史', 'История', 'السجل'],
  more: ['Load more', '加载更多', '載入更多', 'Загрузить ещё', 'تحميل المزيد'],
};
export function schedulerMessages(index: number) {
  return Object.fromEntries(
    Object.entries(labels).map(([key, translations]) => [
      `eventInbox.scheduler.${key}`,
      translations[index],
    ]),
  );
}
