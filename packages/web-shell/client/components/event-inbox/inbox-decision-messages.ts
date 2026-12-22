/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

const labels: Record<string, [string, string, string, string, string]> = {
  workspace: ['Workspace', '工作区', '工作區', 'Проект', 'مساحة العمل'],
  related: [
    'Related session',
    '关联会话',
    '關聯工作階段',
    'Связанный сеанс',
    'الجلسة المرتبطة',
  ],
  policies: ['Policies', '策略', '策略', 'Политики', 'السياسات'],
  playbook: ['Playbook', '剧本', '劇本', 'Сценарий', 'خطة العمل'],
  action: [
    'Proposed action',
    '建议操作',
    '建議操作',
    'Предложение',
    'الإجراء المقترح',
  ],
  reason: ['Reason', '理由', '理由', 'Причина', 'السبب'],
  outcome: [
    'Expected outcome',
    '预期结果',
    '預期結果',
    'Ожидаемый результат',
    'النتيجة المتوقعة',
  ],
  create_session: [
    'Create a new session',
    '新建会话',
    '新增工作階段',
    'Создать сеанс',
    'إنشاء جلسة جديدة',
  ],
  resume_session: [
    'Resume session',
    '恢复会话',
    '恢復工作階段',
    'Возобновить сеанс',
    'استئناف الجلسة',
  ],
  complete_case: [
    'Mark case complete',
    '将任务标记为完成',
    '將任務標記為完成',
    'Отметить задачу выполненной',
    'وضع علامة اكتمال على المهمة',
  ],
  dismiss_event: [
    'Dismiss event',
    '忽略事件',
    '忽略事件',
    'Скрыть событие',
    'تجاهل الحدث',
  ],
  rejected: [
    'Proposal rejected. Redirect to replan or cancel the case.',
    '提案已拒绝。可改派并重新规划，或取消任务。',
    '提案已拒絕。可改派並重新規劃，或取消任務。',
    'Предложение отклонено. Смените сеанс для нового плана или отмените задачу.',
    'رُفض المقترح. أعد التوجيه للتخطيط مجددًا أو ألغِ المهمة.',
  ],
  diagnosisReady: [
    'Read-only diagnosis complete. No fix was applied.',
    '只读诊断已完成，未执行修复。',
    '唯讀診斷已完成，未執行修復。',
    'Диагностика в режиме только для чтения завершена. Исправления не вносились.',
    'اكتمل التشخيص للقراءة فقط. لم يُطبّق أي إصلاح.',
  ],
  readOnlyDispatch: [
    'Read-only PR diagnosis. This will not apply a fix.',
    '仅对 PR 进行只读诊断，不会执行修复。',
    '僅對 PR 進行唯讀診斷，不會執行修復。',
    'Диагностика PR в режиме только для чтения. Исправления вноситься не будут.',
    'تشخيص طلب السحب للقراءة فقط. لن يُطبّق أي إصلاح.',
  ],
  unavailable: [
    'No current proposal to decide on.',
    '暂无可决策的提案。',
    '暫無可決策的提案。',
    'Нет актуального предложения.',
    'لا يوجد مقترح حالي لاتخاذ قرار بشأنه.',
  ],
  approval: [
    'Approval queues this action for rechecking before execution.',
    '批准后操作将排队，执行前会再次核验。',
    '核准後操作將排入佇列，執行前會再次核驗。',
    'После одобрения действие попадёт в очередь на повторную проверку перед выполнением.',
    'بعد الموافقة يدخل الإجراء قائمة الانتظار للتحقق مجددًا قبل التنفيذ.',
  ],
  alternatives: [
    'Reject keeps the case open. Deferring pauses it without a reminder. Cancelling closes it.',
    '拒绝仅否决提案；延后暂停任务，不设提醒；取消则关闭任务。',
    '拒絕僅否決提案；延後會暫停任務，不設提醒；取消則關閉任務。',
    'Отказ оставит задачу открытой. Отсрочка приостановит её без напоминания. Отмена закроет задачу.',
    'يبقي الرفض المهمة مفتوحة، ويوقفها التأجيل مؤقتًا بلا تذكير، ويغلقها الإلغاء.',
  ],
};

export function decisionMessages(index: number) {
  return Object.fromEntries(
    Object.entries(labels).map(([key, translations]) => [
      `eventInbox.decision.${key}`,
      translations[index],
    ]),
  );
}
