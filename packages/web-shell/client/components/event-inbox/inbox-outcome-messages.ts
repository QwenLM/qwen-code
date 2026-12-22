/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

const labels: Record<string, [string, string, string, string, string]> = {
  region: [
    'Case outcome',
    '任务处理结果',
    '任務處理結果',
    'Итог задачи',
    'نتيجة المهمة',
  ],
  'badge.ok': ['Verified', '已验证', '已驗證', 'Подтверждено', 'مؤكّد'],
  'badge.info': ['Recorded', '已记录', '已記錄', 'Зафиксировано', 'مُسجّل'],
  'badge.warning': ['Attention', '需关注', '需關注', 'Внимание', 'انتباه'],
  'badge.error': ['Anomaly', '异常', '異常', 'Аномалия', 'شذوذ'],
  'title.verified_completed': [
    'Completed and verified',
    '已验证并完成',
    '已驗證並完成',
    'Завершено и проверено',
    'مكتمل ومؤكّد',
  ],
  'title.completed_unverified': [
    'Completed without verification step',
    '已完成但缺少验证步骤',
    '已完成但缺少驗證步驟',
    'Завершено без этапа проверки',
    'مكتمل من دون خطوة تحقق',
  ],
  'title.cancelled': [
    'Case cancelled',
    '任务已取消',
    '任務已取消',
    'Задача отменена',
    'تم إلغاء المهمة',
  ],
  'title.readonly_diagnosed': [
    'Read-only diagnosis ready',
    '只读诊断已就绪',
    '唯讀診斷已就緒',
    'Диагностика (только чтение) готова',
    'التشخيص للقراءة فقط جاهز',
  ],
  'title.delivery_uncertain': [
    'Delivery outcome uncertain',
    '投递结果不明',
    '投遞結果不明',
    'Результат доставки не подтверждён',
    'نتيجة التسليم غير مؤكدة',
  ],
  'title.dispatch_failed': [
    'Dispatch failed',
    '派发执行失败',
    '派發執行失敗',
    'Ошибка отправки',
    'فشل الإرسال',
  ],
  'title.not_delivered': [
    'Not delivered to session',
    '未能投递至会话',
    '未能投遞至工作階段',
    'Не доставлено в сеанс',
    'لم يتم التسليم إلى الجلسة',
  ],
  'title.needs_attention_retry': [
    'Repeated attempts need attention',
    '多次尝试后仍需人工关注',
    '多次嘗試後仍需人工關注',
    'Повторные попытки требуют внимания',
    'المحاولات المتكررة تحتاج إلى انتباه',
  ],
  'title.in_progress': [
    'In progress after repeated attempts',
    '多次尝试后仍在处理中',
    '多次嘗試後仍在處理中',
    'В работе после повторных попыток',
    'قيد المعالجة بعد محاولات متكررة',
  ],
  'summary.verified_completed': [
    'The recorded completion is backed by verification or direct case closure.',
    '本次完成具备验证记录或直接关闭依据。',
    '本次完成具備驗證記錄或直接關閉依據。',
    'Завершение подтверждено проверкой или прямым закрытием задачи.',
    'الاكتمال المسجّل مدعوم بالتحقق أو بالإغلاق المباشر للمهمة.',
  ],
  'summary.completed_unverified': [
    'The case reached completed without a verifying step in history. Check the outcome before treating it as resolved.',
    '任务在历史中缺少验证步骤即标记完成，请核对实际结果后再视为已解决。',
    '任務在歷史中缺少驗證步驟即標記完成，請核對實際結果後再視為已解決。',
    'Задача перешла в завершённое состояние без этапа проверки в истории. Проверьте результат перед закрытием вопроса.',
    'وصلت المهمة إلى حالة الاكتمال من دون خطوة تحقق في السجل. تحقّق من النتيجة قبل اعتبارها محلولة.',
  ],
  'summary.cancelled': [
    'This case was cancelled with no unresolved delivery warning.',
    '该任务已取消，且无未决的投递异常。',
    '該任務已取消，且無未決的投遞異常。',
    'Задача отменена без неподтверждённой доставки.',
    'أُلغيت هذه المهمة من دون تحذير تسليم غير محسوم.',
  ],
  'summary.readonly_diagnosed': [
    'Read-only inspection finished with no edits or fixes applied. Review the findings before taking action.',
    '仅完成了只读排查，尚未应用任何修复或改动；请先查看结论再决定下一步。',
    '僅完成了唯讀排查，尚未套用任何修復或更動；請先檢視結論再決定下一步。',
    'Выполнена только диагностика без изменений и исправлений. Изучите выводы перед дальнейшими действиями.',
    'اكتمل الفحص للقراءة فقط من دون تطبيق أي تعديلات أو إصلاحات. راجع النتائج قبل اتخاذ إجراء.',
  ],
  'summary.delivery_uncertain': [
    'A prior dispatch has no confirmed receipt. Re-check status and inspect the session before taking further action.',
    '此前派发尚未收到确认回执，请先重新核对状态并检查会话，切勿盲目重复执行。',
    '先前派發尚未收到確認回執，請先重新核對狀態並檢查工作階段，切勿盲目重複執行。',
    'Для предыдущей отправки нет подтверждения доставки. Повторно проверьте статус и сеанс перед дальнейшими действиями.',
    'لا يوجد إيصال مؤكد لإرسال سابق. أعد التحقق من الحالة وافحص الجلسة قبل اتخاذ أي إجراء إضافي.',
  ],
  'summary.delivery_uncertain_cancelled': [
    'The case is cancelled, but an earlier dispatch still has no confirmed receipt. Check the session before acting.',
    '任务已取消，但此前的派发仍无确认回执；操作前请先核对相关会话。',
    '任務已取消，但先前的派發仍無確認回執；操作前請先核對相關工作階段。',
    'Задача отменена, но для более ранней отправки всё ещё нет подтверждения доставки. Проверьте сеанс перед действием.',
    'أُلغيت المهمة، لكن إرسالًا سابقًا ما يزال بلا إيصال مؤكد. تحقّق من الجلسة قبل المتابعة.',
  ],
  'summary.dispatch_failed': [
    'The daemon confirmed the dispatch failed and did not complete. Re-check status before deciding next steps.',
    '守护进程已确认本次派发失败且未完成，请重新核对状态后再决定下一步。',
    '守護程序已確認本次派發失敗且未完成，請重新核對狀態後再決定下一步。',
    'Демон подтвердил, что отправка не удалась и не завершилась. Повторно проверьте статус перед следующим шагом.',
    'أكّد الخادم الخفي أن الإرسال فشل ولم يكتمل. أعد التحقق من الحالة قبل تحديد الخطوة التالية.',
  ],
  'summary.not_delivered': [
    'The dispatch did not reach the target session. Review history or re-check status before deciding next steps.',
    '派发未能送达目标会话，请结合历史记录或重新核对状态后再做决定。',
    '派發未能送達目標工作階段，請結合歷史記錄或重新核對狀態後再做決定。',
    'Отправка не дошла до целевого сеанса. Проверьте историю или обновите статус перед следующим шагом.',
    'لم يصل الإرسال إلى الجلسة المستهدفة. راجع السجل أو أعد التحقق من الحالة قبل تحديد الخطوة التالية.',
  ],
  'summary.needs_attention_retry': [
    'Multiple attempts did not settle this case. Inspect history and decide how to proceed.',
    '经过多次尝试后任务仍未闭环，请检查历史记录并人工判断下一步。',
    '經過多次嘗試後任務仍未閉環，請檢查歷史記錄並人工判斷下一步。',
    'Несколько попыток не завершили задачу. Изучите историю и выберите дальнейшие действия.',
    'لم تحسم المحاولات المتعددة هذه المهمة. راجع السجل وقرّر كيفية المتابعة.',
  ],
  'summary.in_progress': [
    'The case is still active after multiple attempts. Re-check status to verify progress.',
    '任务在多次尝试后仍在处理中，可随时重新核对最新状态。',
    '任務在多次嘗試後仍在處理中，可隨時重新核對最新狀態。',
    'Задача всё ещё выполняется после нескольких попыток. Обновите статус, чтобы проверить прогресс.',
    'المهمة ما تزال قيد التنفيذ بعد عدة محاولات. أعد التحقق من الحالة لمتابعة التقدم.',
  ],
  handler: [
    'Handled by session',
    '处理会话',
    '處理工作階段',
    'Обработано сеансом',
    'تمت المعالجة عبر الجلسة',
  ],
  duration: ['Elapsed', '耗时', '耗時', 'Длительность', 'المدة'],
  attempts: ['Attempts', '尝试次数', '嘗試次數', 'Попытки', 'المحاولات'],
  recheck: [
    'Re-check status',
    '重新核对状态',
    '重新核對狀態',
    'Проверить статус',
    'إعادة التحقق من الحالة',
  ],
  openSession: [
    'Open session',
    '打开会话',
    '開啟工作階段',
    'Открыть сеанс',
    'فتح الجلسة',
  ],
};

export function outcomeMessages(index: number): Record<string, string> {
  return Object.fromEntries(
    Object.entries(labels).map(([key, translations]) => [
      `eventInbox.outcome.${key}`,
      translations[index] ?? translations[0],
    ]),
  );
}
