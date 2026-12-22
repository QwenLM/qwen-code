/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

const labels: Record<string, [string, string, string, string, string]> = {
  title: ['Ask AI', '问 AI', '問 AI', 'Спросить ИИ', 'اسأل الذكاء الاصطناعي'],
  subtitle: [
    'Read-only inbox analysis. Nothing is sent until you ask.',
    '只读收件箱分析，仅在你主动提问时发送。',
    '唯讀收件匣分析，僅在你主動提問時傳送。',
    'Анализ входящих только для чтения. Данные отправляются только после вопроса.',
    'تحليل للقراءة فقط لصندوق الأحداث. لا يُرسل شيء إلا عند طرح سؤالك.',
  ],
  scopeLabel: [
    'Context scope',
    '提问范围',
    '提問範圍',
    'Область контекста',
    'نطاق السياق',
  ],
  scopeAll: ['All events', '全部事件', '全部事件', 'Все события', 'كل الأحداث'],
  scopeView: [
    'Current view',
    '当前视图',
    '目前檢視',
    'Текущий вид',
    'العرض الحالي',
  ],
  scopeSelected: [
    'Selected item',
    '当前选中项',
    '目前選取項',
    'Выбранный элемент',
    'العنصر المحدد',
  ],
  noSelectionHint: [
    'Select a case or event to narrow to the selected item.',
    '选中一条任务或事件后可按当前选中项提问。',
    '選取一項任務或事件後即可依目前選取項提問。',
    'Выберите задачу или событие, чтобы сузить контекст до выбранного элемента.',
    'حدّد مهمة أو حدثًا لتضييق النطاق إلى العنصر المحدد.',
  ],
  promptsLabel: [
    'Suggested questions',
    '快捷提问',
    '快捷提問',
    'Быстрые вопросы',
    'أسئلة مقترحة',
  ],
  promptPriority: [
    'What needs my attention first?',
    '我最应该先处理什么？',
    '我最應該先處理什麼？',
    'Что требует внимания в первую очередь?',
    'ما الذي يحتاج إلى انتباهي أولًا؟',
  ],
  promptBlockers: [
    'Summarize current blockers and risks',
    '总结当前阻塞与风险',
    '彙整目前阻塞與風險',
    'Кратко о текущих блокерах и рисках',
    'لخّص العوائق والمخاطر الحالية',
  ],
  promptPrs: [
    'Which PRs are failing or ready to merge?',
    '哪些 PR 出错或已可合并？',
    '哪些 PR 發生錯誤或已可合併？',
    'Какие PR с ошибками или готовы к слиянию?',
    'ما طلبات السحب المتعثرة أو الجاهزة للدمج؟',
  ],
  promptCleanup: [
    'What is safe to clean up or defer?',
    '哪些事项可以安全清理或延后？',
    '哪些項目可以安全清理或延後？',
    'Что можно безопасно очистить или отложить?',
    'ما الذي يمكن تنظيفه أو تأجيله بأمان؟',
  ],
  placeholder: [
    'Ask about these inbox items…',
    '输入关于这些收件箱条目的问题…',
    '輸入關於這些收件匣項目的問題…',
    'Задайте вопрос по этим событиям…',
    'اطرح سؤالًا حول عناصر صندوق الأحداث…',
  ],
  submit: ['Ask', '提问', '提問', 'Спросить', 'اسأل'],
  stop: ['Stop', '停止', '停止', 'Остановить', 'إيقاف'],
  noModels: [
    'No assistant model is available.',
    '暂无可用助手模型。',
    '暫無可用助手模型。',
    'Нет доступной модели помощника.',
    'لا يوجد نموذج مساعد متاح.',
  ],
  emptyHint: [
    'Choose a scope and ask a question, or pick a suggested prompt above. No model request runs until you submit.',
    '选择范围并输入问题，或点选上方快捷提问；仅在你显式提交时才调用模型。',
    '選擇範圍並輸入問題，或點選上方快捷提問；僅在你明確送出時才呼叫模型。',
    'Выберите область и задайте вопрос или нажмите на подсказку выше. Запрос к модели не отправляется до нажатия кнопки.',
    'اختر النطاق واطرح سؤالك أو اختر أحد الأسئلة المقترحة أعلاه. لن يُرسل أي طلب للنموذج قبل الإرسال الصريح.',
  ],
  answerTitle: ['Answer', '回答', '回答', 'Ответ', 'الإجابة'],
  actionsTitle: [
    'Suggested actions (read-only)',
    '建议操作摘要（只读）',
    '建議操作摘要（唯讀）',
    'Предлагаемые действия (только чтение)',
    'ملخص الإجراءات المقترحة (للقراءة فقط)',
  ],
  actionsNotice: [
    'Ask AI never runs actions or modifies cases. Open Manual view to review and approve executable actions.',
    '问 AI 不会自动执行操作或修改任务；如需审批并执行，请前往手动视图。',
    '問 AI 不會自動執行操作或修改任務；如需核准並執行，請前往手動檢視。',
    'Помощник не выполняет действия и не изменяет задачи. Откройте ручной режим для проверки и одобрения.',
    'لا ينفّذ «اسأل الذكاء الاصطناعي» أي إجراءات ولا يعدّل المهام. افتح العرض اليدوي لمراجعة الإجراءات القابلة للتنفيذ واعتمادها.',
  ],
  actionsReadOnlyOnly: [
    'Read-only recommendations only; no executable actions were proposed.',
    '仅包含只读建议，没有需要审批执行的动作。',
    '僅包含唯讀建議，沒有需要核准執行的動作。',
    'Только рекомендации для чтения; исполняемых действий нет.',
    'توصيات للقراءة فقط؛ لم تُقترح أي إجراءات قابلة للتنفيذ.',
  ],
  openManual: [
    'Review in Manual',
    '前往手动视图处理',
    '前往手動檢視處理',
    'Открыть в ручном режиме',
    'المراجعة في العرض اليدوي',
  ],
  inspectEvent: [
    'Inspect event',
    '查看证据',
    '查看證據',
    'Посмотреть событие',
    'فحص الحدث',
  ],
  notice: [
    'Read-only. The scope only focuses your question; when you submit, event summaries from all authorized workspaces may be sent to the selected model.',
    '只读模式。所选范围仅指定提问重点；提交问题时，所有已授权工作区的事件摘要都可能发送给所选模型。',
    '唯讀模式。所選範圍僅指定提問重點；送出問題時，所有已授權工作區的事件摘要都可能傳送給所選模型。',
    'Только чтение. Выбранная область лишь задаёт фокус вопроса; при отправке выбранной модели могут быть переданы сводки событий из всех авторизованных рабочих областей.',
    'للقراءة فقط. يحدّد النطاق تركيز سؤالك فقط؛ عند الإرسال قد تُرسل ملخصات الأحداث من جميع مساحات العمل المصرح بها إلى النموذج المحدد.',
  ],
};

export function askMessages(index: number) {
  return Object.fromEntries(
    Object.entries(labels).map(([key, translations]) => [
      `eventInbox.ask.${key}`,
      translations[index],
    ]),
  );
}
