/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

type MessageEntry =
  | string
  | ((vars?: Record<string, string | number>) => string);

/**
 * Interactive Web Shell strings for `experimental.goalStages` workflow controls
 * and stage inspection. Replaced with `goal-stages-messages.transcript-stub.ts`
 * during `--mode transcript` builds so `/export html` stays lean.
 */
export const GOAL_STAGES_MESSAGES_EN: Record<string, MessageEntry> = {
  'workflow.goal.pause': 'Pause',
  'workflow.goal.resume': 'Continue execution',
  'workflow.goal.confirmContinue': 'Confirm & continue',
  'workflow.goal.dismissConfirmation': 'Dismiss',
  'workflow.goal.pendingAction': 'Pending action',
  'workflow.goal.stageSummary': 'Stage summary',
  'workflow.goal.stageDeliverables': 'Stage deliverables',
  'workflow.goal.completedSummary': (v) =>
    `${v?.['completed'] ?? 0} stage${Number(v?.['completed'] ?? 0) === 1 ? '' : 's'} completed · ${v?.['deliverables'] ?? 0} deliverable${Number(v?.['deliverables'] ?? 0) === 1 ? '' : 's'}`,
  'workflow.goal.openStages': 'Open stage progress',
  'workflow.goal.confirmContinuePrompt': (v) =>
    v?.['pendingAction']
      ? `Confirmed: ${v['pendingAction']}. Please continue to the next stage.`
      : 'Confirmed. Please continue executing the current Goal.',
  'workflow.goal.emptyNoStages':
    'Stages will appear here once the agent breaks down this Goal.',
  'workflow.goal.inlineTitle': 'Stage progress',
  'workflow.goal.collapse': 'Collapse stages',
  'workflow.goal.expand': 'Expand stages',
  'workflow.goal.fullscreenGraph': 'Fullscreen flowchart',
  'workflow.goal.approvalBannerTitle': 'Confirmation required',
  'workflow.goal.tabOverview': 'Overview',
  'workflow.goal.tabLog': 'Log',
  'workflow.goal.tabGraph': 'Graph',
  'workflow.goal.tabMembers': 'Members',
  'workflow.goal.eyebrow': 'GOAL',
  'workflow.goal.live': 'Live',
  'workflow.goal.showFull': 'Show full',
  'workflow.goal.showLess': 'Collapse',
  'workflow.goal.runningNow': 'Running',
  'workflow.goal.stagesHeading': 'Stages',
  'workflow.goal.logSearchPlaceholder': 'Search log…',
  'workflow.goal.logEmpty': 'No matching log entries.',
  'workflow.goal.logLatest': 'Latest',
  'workflow.goal.timelineFirst': 'First frame',
  'workflow.goal.timelinePrev': 'Previous frame',
  'workflow.goal.timelinePlay': 'Play timeline',
  'workflow.goal.timelinePause': 'Pause timeline',
  'workflow.goal.timelineNext': 'Next frame',
  'workflow.goal.timelineJumpLive': 'Jump to live',
  'workflow.goal.legendCompleted': 'Completed',
  'workflow.goal.legendActive': 'Active / Dependency',
  'workflow.goal.legendAttention': 'Waiting / Attention',
  'workflow.goal.membersWorking': 'WORKING',
  'workflow.goal.membersStandingBy': 'STANDING BY',
};

export const GOAL_STAGES_MESSAGES_ZH: Record<string, MessageEntry> = {
  'workflow.goal.pause': '暂停',
  'workflow.goal.resume': '继续执行',
  'workflow.goal.confirmContinue': '确认并继续',
  'workflow.goal.dismissConfirmation': '暂不确认',
  'workflow.goal.pendingAction': '待确认动作',
  'workflow.goal.stageSummary': '阶段总结',
  'workflow.goal.stageDeliverables': '阶段交付物',
  'workflow.goal.completedSummary': (v) =>
    `已完成 ${v?.['completed'] ?? 0} 个阶段 · ${v?.['deliverables'] ?? 0} 份交付物`,
  'workflow.goal.openStages': '查看阶段进度',
  'workflow.goal.confirmContinuePrompt': (v) =>
    v?.['pendingAction']
      ? `已确认：${v['pendingAction']}。请继续推进下一阶段。`
      : '已确认，请继续执行当前目标。',
  'workflow.goal.emptyNoStages':
    '当 Agent 拆解该目标后，阶段进度将显示在这里。',
  'workflow.goal.inlineTitle': '阶段进度',
  'workflow.goal.collapse': '收起阶段图',
  'workflow.goal.expand': '展开阶段图',
  'workflow.goal.fullscreenGraph': '全屏流程图',
  'workflow.goal.approvalBannerTitle': '等待确认继续',
  'workflow.goal.tabOverview': '概览',
  'workflow.goal.tabLog': '日志',
  'workflow.goal.tabGraph': '流程图',
  'workflow.goal.tabMembers': '成员',
  'workflow.goal.eyebrow': '目标',
  'workflow.goal.live': '实时',
  'workflow.goal.showFull': '展开全文',
  'workflow.goal.showLess': '收起',
  'workflow.goal.runningNow': '执行中',
  'workflow.goal.stagesHeading': '阶段',
  'workflow.goal.logSearchPlaceholder': '搜索日志…',
  'workflow.goal.logEmpty': '暂无匹配的日志记录。',
  'workflow.goal.logLatest': '最新',
  'workflow.goal.timelineFirst': '第一帧',
  'workflow.goal.timelinePrev': '上一帧',
  'workflow.goal.timelinePlay': '播放演进',
  'workflow.goal.timelinePause': '暂停播放',
  'workflow.goal.timelineNext': '下一帧',
  'workflow.goal.timelineJumpLive': '回到实时状态',
  'workflow.goal.legendCompleted': '已完成',
  'workflow.goal.legendActive': '执行中 / 依赖',
  'workflow.goal.legendAttention': '待确认 / 等待',
  'workflow.goal.membersWorking': '执行中',
  'workflow.goal.membersStandingBy': '待命 / 已完成',
};

export const GOAL_STAGES_MESSAGES_ZH_TW: Record<string, MessageEntry> = {
  'workflow.goal.pause': '暫停',
  'workflow.goal.resume': '繼續執行',
  'workflow.goal.confirmContinue': '確認並繼續',
  'workflow.goal.dismissConfirmation': '暫不確認',
  'workflow.goal.pendingAction': '待確認動作',
  'workflow.goal.stageSummary': '階段總結',
  'workflow.goal.stageDeliverables': '階段交付物',
  'workflow.goal.completedSummary': (v) =>
    `已完成 ${v?.['completed'] ?? 0} 個階段 · ${v?.['deliverables'] ?? 0} 份交付物`,
  'workflow.goal.openStages': '檢視階段進度',
  'workflow.goal.confirmContinuePrompt': (v) =>
    v?.['pendingAction']
      ? `已確認：${v['pendingAction']}。請繼續推進下一階段。`
      : '已確認，請繼續執行當前目標。',
  'workflow.goal.emptyNoStages':
    '當 Agent 拆解該目標後，階段進度將顯示在這裡。',
  'workflow.goal.inlineTitle': '階段進度',
  'workflow.goal.collapse': '收合階段圖',
  'workflow.goal.expand': '展開階段圖',
  'workflow.goal.fullscreenGraph': '全螢幕流程圖',
  'workflow.goal.approvalBannerTitle': '等待確認繼續',
  'workflow.goal.tabOverview': '概覽',
  'workflow.goal.tabLog': '日誌',
  'workflow.goal.tabGraph': '流程圖',
  'workflow.goal.tabMembers': '成員',
  'workflow.goal.eyebrow': '目標',
  'workflow.goal.live': '即時',
  'workflow.goal.showFull': '展開全文',
  'workflow.goal.showLess': '收合',
  'workflow.goal.runningNow': '執行中',
  'workflow.goal.stagesHeading': '階段',
  'workflow.goal.logSearchPlaceholder': '搜尋日誌…',
  'workflow.goal.logEmpty': '暫無符合的日誌記錄。',
  'workflow.goal.logLatest': '最新',
  'workflow.goal.timelineFirst': '第一幀',
  'workflow.goal.timelinePrev': '上一幀',
  'workflow.goal.timelinePlay': '播放演進',
  'workflow.goal.timelinePause': '暫停播放',
  'workflow.goal.timelineNext': '下一幀',
  'workflow.goal.timelineJumpLive': '回到即時狀態',
  'workflow.goal.legendCompleted': '已完成',
  'workflow.goal.legendActive': '執行中 / 依賴',
  'workflow.goal.legendAttention': '待確認 / 等待',
  'workflow.goal.membersWorking': '執行中',
  'workflow.goal.membersStandingBy': '待命 / 已完成',
};

export const GOAL_STAGES_MESSAGES_RU: Record<string, MessageEntry> = {
  'workflow.goal.pause': 'Пауза',
  'workflow.goal.resume': 'Продолжить выполнение',
  'workflow.goal.confirmContinue': 'Подтвердить и продолжить',
  'workflow.goal.dismissConfirmation': 'Скрыть',
  'workflow.goal.pendingAction': 'Ожидает действия',
  'workflow.goal.stageSummary': 'Итоги этапа',
  'workflow.goal.stageDeliverables': 'Результаты этапа',
  'workflow.goal.completedSummary': (v) =>
    `Завершено этапов: ${v?.['completed'] ?? 0} · результатов: ${v?.['deliverables'] ?? 0}`,
  'workflow.goal.openStages': 'Открыть прогресс этапов',
  'workflow.goal.confirmContinuePrompt': (v) =>
    v?.['pendingAction']
      ? `Подтверждено: ${v['pendingAction']}. Продолжите выполнение следующего этапа.`
      : 'Подтверждено. Продолжите выполнение текущей цели.',
  'workflow.goal.emptyNoStages':
    'Этапы появятся здесь после того, как агент разобьёт эту цель.',
  'workflow.goal.inlineTitle': 'Прогресс этапов',
  'workflow.goal.collapse': 'Свернуть этапы',
  'workflow.goal.expand': 'Развернуть этапы',
  'workflow.goal.fullscreenGraph': 'Схема во весь экран',
  'workflow.goal.approvalBannerTitle': 'Требуется подтверждение',
  'workflow.goal.tabOverview': 'Обзор',
  'workflow.goal.tabLog': 'Журнал',
  'workflow.goal.tabGraph': 'Граф',
  'workflow.goal.tabMembers': 'Участники',
  'workflow.goal.eyebrow': 'ЦЕЛЬ',
  'workflow.goal.live': 'В эфире',
  'workflow.goal.showFull': 'Показать полностью',
  'workflow.goal.showLess': 'Свернуть',
  'workflow.goal.runningNow': 'Выполняется',
  'workflow.goal.stagesHeading': 'Этапы',
  'workflow.goal.logSearchPlaceholder': 'Поиск по журналу…',
  'workflow.goal.logEmpty': 'Нет подходящих записей журнала.',
  'workflow.goal.logLatest': 'К последним',
  'workflow.goal.timelineFirst': 'Первый кадр',
  'workflow.goal.timelinePrev': 'Предыдущий кадр',
  'workflow.goal.timelinePlay': 'Воспроизвести',
  'workflow.goal.timelinePause': 'Пауза',
  'workflow.goal.timelineNext': 'Следующий кадр',
  'workflow.goal.timelineJumpLive': 'К текущему состоянию',
  'workflow.goal.legendCompleted': 'Завершено',
  'workflow.goal.legendActive': 'Активно / Зависимость',
  'workflow.goal.legendAttention': 'Ожидание / Внимание',
  'workflow.goal.membersWorking': 'В РАБОТЕ',
  'workflow.goal.membersStandingBy': 'В ОЖИДАНИИ',
};

export const GOAL_STAGES_MESSAGES_AR: Record<string, MessageEntry> = {
  'workflow.goal.pause': 'إيقاف مؤقت',
  'workflow.goal.resume': 'متابعة التنفيذ',
  'workflow.goal.confirmContinue': 'تأكيد ومتابعة',
  'workflow.goal.dismissConfirmation': 'تجاهل',
  'workflow.goal.pendingAction': 'إجراء قيد الانتظار',
  'workflow.goal.stageSummary': 'ملخص المرحلة',
  'workflow.goal.stageDeliverables': 'مخرجات المرحلة',
  'workflow.goal.completedSummary': (v) =>
    `اكتمل ${v?.['completed'] ?? 0} مرحلة · ${v?.['deliverables'] ?? 0} مخرجات`,
  'workflow.goal.openStages': 'فتح تقدم المراحل',
  'workflow.goal.confirmContinuePrompt': (v) =>
    v?.['pendingAction']
      ? `تم التأكيد: ${v['pendingAction']}. يرجى المتابعة إلى المرحلة التالية.`
      : 'تم التأكيد. يرجى متابعة تنفيذ الهدف الحالي.',
  'workflow.goal.emptyNoStages':
    'ستظهر المراحل هنا بمجرد أن يقسم الوكيل هذا الهدف.',
  'workflow.goal.inlineTitle': 'تقدم المراحل',
  'workflow.goal.collapse': 'طي المراحل',
  'workflow.goal.expand': 'توسيع المراحل',
  'workflow.goal.fullscreenGraph': 'مخطط بملء الشاشة',
  'workflow.goal.approvalBannerTitle': 'يلزم التأكيد للمتابعة',
  'workflow.goal.tabOverview': 'نظرة عامة',
  'workflow.goal.tabLog': 'السجل',
  'workflow.goal.tabGraph': 'المخطط',
  'workflow.goal.tabMembers': 'الأعضاء',
  'workflow.goal.eyebrow': 'الهدف',
  'workflow.goal.live': 'مباشر',
  'workflow.goal.showFull': 'عرض الكامل',
  'workflow.goal.showLess': 'طي',
  'workflow.goal.runningNow': 'قيد التنفيذ',
  'workflow.goal.stagesHeading': 'المراحل',
  'workflow.goal.logSearchPlaceholder': 'البحث في السجل…',
  'workflow.goal.logEmpty': 'لا توجد إدخالات سجل مطابقة.',
  'workflow.goal.logLatest': 'الأحدث',
  'workflow.goal.timelineFirst': 'الإطار الأول',
  'workflow.goal.timelinePrev': 'الإطار السابق',
  'workflow.goal.timelinePlay': 'تشغيل الخط الزمني',
  'workflow.goal.timelinePause': 'إيقاف مؤقت',
  'workflow.goal.timelineNext': 'الإطار التالي',
  'workflow.goal.timelineJumpLive': 'الانتقال إلى المباشر',
  'workflow.goal.legendCompleted': 'مكتمل',
  'workflow.goal.legendActive': 'نشط / اعتمادية',
  'workflow.goal.legendAttention': 'انتظار / تنبيه',
  'workflow.goal.membersWorking': 'قيد العمل',
  'workflow.goal.membersStandingBy': 'في وضع الاستعداد',
};

export const GOAL_STAGES_MESSAGES_JA: Record<string, MessageEntry> = {
  'workflow.goal.pause': '一時停止',
  'workflow.goal.resume': '実行を続行',
  'workflow.goal.confirmContinue': '確認して続行',
  'workflow.goal.dismissConfirmation': '閉じる',
  'workflow.goal.pendingAction': '確認待ちの操作',
  'workflow.goal.stageSummary': 'ステージ要約',
  'workflow.goal.stageDeliverables': 'ステージ成果物',
  'workflow.goal.completedSummary': (v) =>
    `${v?.['completed'] ?? 0} ステージ完了 · ${v?.['deliverables'] ?? 0} 件の成果物`,
  'workflow.goal.openStages': 'ステージ進捗を開く',
  'workflow.goal.confirmContinuePrompt': (v) =>
    v?.['pendingAction']
      ? `確認済み: ${v['pendingAction']}。次のステージへ続行してください。`
      : '確認済みです。現在の Goal の実行を続行してください。',
  'workflow.goal.emptyNoStages':
    'エージェントがこの Goal を分解すると、ステージ進捗がここに表示されます。',
  'workflow.goal.inlineTitle': 'ステージ進捗',
  'workflow.goal.collapse': 'ステージを折りたたむ',
  'workflow.goal.expand': 'ステージを展開',
  'workflow.goal.fullscreenGraph': '全画面フローチャート',
  'workflow.goal.approvalBannerTitle': '続行の確認が必要です',
  'workflow.goal.tabOverview': '概要',
  'workflow.goal.tabLog': 'ログ',
  'workflow.goal.tabGraph': 'グラフ',
  'workflow.goal.tabMembers': 'メンバー',
  'workflow.goal.eyebrow': '目標',
  'workflow.goal.live': 'ライブ',
  'workflow.goal.showFull': '全文を表示',
  'workflow.goal.showLess': '折りたたむ',
  'workflow.goal.runningNow': '実行中',
  'workflow.goal.stagesHeading': 'ステージ',
  'workflow.goal.logSearchPlaceholder': 'ログを検索…',
  'workflow.goal.logEmpty': '一致するログ項目はありません。',
  'workflow.goal.logLatest': '最新へ',
  'workflow.goal.timelineFirst': '最初のフレーム',
  'workflow.goal.timelinePrev': '前のフレーム',
  'workflow.goal.timelinePlay': 'タイムラインを再生',
  'workflow.goal.timelinePause': 'タイムラインを一時停止',
  'workflow.goal.timelineNext': '次のフレーム',
  'workflow.goal.timelineJumpLive': 'ライブ状態へ戻る',
  'workflow.goal.legendCompleted': '完了',
  'workflow.goal.legendActive': '実行中 / 依存関係',
  'workflow.goal.legendAttention': '待機中 / 要確認',
  'workflow.goal.membersWorking': '実行中',
  'workflow.goal.membersStandingBy': '待機中',
};
