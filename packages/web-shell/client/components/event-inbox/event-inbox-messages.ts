/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

type MessageEntry =
  | string
  | ((vars?: Record<string, string | number>) => string);

export const EVENT_INBOX_MESSAGES_EN: Record<string, MessageEntry> = {
  'eventInbox.navTitle': 'Event Inbox',
  'eventInbox.fix': 'Fix PR…',
  'eventInbox.fixPrompt': (v) =>
    `Check the current head of ${v?.['pr']}. Address this signal: ${v?.['name']}. Verify the changes and report results. Do not merge or dismiss reviews.`,
  'eventInbox.title': 'Event Inbox',
  'eventInbox.subtitle':
    'State-transition triage queue with in-place session handling',
  'eventInbox.tab.inbox': 'Inbox',
  'eventInbox.tab.all': 'All activity',
  'eventInbox.tab.resolved': 'Resolved',
  'eventInbox.filter.all': 'All',
  'eventInbox.filter.blocking': 'Blocking',
  'eventInbox.filter.error': 'Errors',
  'eventInbox.filter.completed': 'Completed',
  'eventInbox.filter.pr': 'PR',
  'eventInbox.filter.ops': 'Background & Ops',
  'eventInbox.searchPlaceholder': 'Search events, sessions, branches, PRs…',
  'eventInbox.workspaceAll': 'All workspaces',
  'eventInbox.workspaceStandalone': 'Standalone',
  'eventInbox.archiveMerged': 'Archive merged sessions in view',
  'eventInbox.releaseIdle': 'Release idle sessions in view',
  'eventInbox.refresh': 'Refresh',
  'eventInbox.ackVisible': 'Mark visible done',
  'eventInbox.ackVisibleCount': (v) => `Done (${v?.['count'] ?? 0})`,
  'eventInbox.severity.p0': 'P0 Blocking',
  'eventInbox.severity.p1': 'P1 Action',
  'eventInbox.severity.p2': 'P2 Activity',
  'eventInbox.liveEdge': 'New',
  'eventInbox.occurrences': (v) => `×${v?.['count'] ?? 1}`,
  'eventInbox.durationSec': (v) => `${v?.['seconds'] ?? 0}s`,
  'eventInbox.durationMin': (v) => `${v?.['minutes'] ?? 0}m`,
  'eventInbox.parentSession': (v) => `Parent: ${v?.['name'] ?? ''}`,
  'eventInbox.kind.permission_requested': 'Waiting for approval',
  'eventInbox.kind.question_asked': 'Waiting for answer',
  'eventInbox.kind.sub_session_failed': 'Sub-session failed',
  'eventInbox.kind.turn_errored': 'Turn failed',
  'eventInbox.kind.daemon_issue': 'Daemon alert',
  'eventInbox.kind.pr_attention': (v) => `PR #${v?.['pr'] ?? ''} needs action`,
  'eventInbox.kind.sub_session_completed': 'Sub-session finished',
  'eventInbox.kind.turn_completed': 'Turn finished',
  'eventInbox.kind.pr_merged_cleanup': (v) =>
    `PR #${v?.['pr'] ?? ''} merged — ready to archive`,
  'eventInbox.kind.pr_ready_to_merge': (v) =>
    `PR #${v?.['pr'] ?? ''} ready to merge`,
  'eventInbox.kind.background_running': 'Active / background work',
  'eventInbox.kind.session_idle_resident': 'Idle in memory (releasable)',
  'eventInbox.prTransition': (v) => `${v?.['from'] ?? ''} → ${v?.['to'] ?? ''}`,
  'eventInbox.resolved.auto_resolved': 'Auto-resolved',
  'eventInbox.resolved.acked': 'Marked done',
  'eventInbox.empty.inboxTitle': 'Inbox is clear',
  'eventInbox.empty.inboxDescription':
    'New approvals, errors, turn completions, and PR alerts will surface here automatically.',
  'eventInbox.empty.allTitle': 'No matching events',
  'eventInbox.empty.allDescription':
    'Try clearing the search query or switching workspace and category filters.',
  'eventInbox.empty.resolvedTitle': 'No resolved events yet',
  'eventInbox.empty.resolvedDescription':
    'Handled approvals, cleared errors, and acknowledged items appear here.',
  'eventInbox.side.placeholderTitle': 'Select an event to handle in place',
  'eventInbox.side.placeholderDescription':
    'Click any event card on the left to inspect and act on the session here without leaving the inbox.',
  'eventInbox.side.startTriage': 'Start triage',
  'eventInbox.side.queuePosition': (v) =>
    `${v?.['current'] ?? 0} / ${v?.['total'] ?? 0}`,
  'eventInbox.side.previous': 'Previous event',
  'eventInbox.side.next': 'Next event',
  'eventInbox.side.doneAndNext': 'Done & Next',
  'eventInbox.side.doneAndNextHint':
    'Mark this event done and advance to the next item (Alt+E)',
  'eventInbox.side.ack': 'Done',
  'eventInbox.side.ackHint': 'Mark this event done',
  'eventInbox.side.stop': 'Stop',
  'eventInbox.side.release': 'Release',
  'eventInbox.side.archive': 'Archive',
  'eventInbox.side.openFull': 'Open in main view',
  'eventInbox.side.close': 'Close pane',
  'eventInbox.side.backToInbox': 'Back to inbox',
  'eventInbox.side.resizeHandle': 'Resize event inbox and session pane',
  'eventInbox.side.actionFailed': (v) => `Action failed: ${v?.['error'] ?? ''}`,
  'eventInbox.side.paneError': 'Session pane encountered an error',
  'eventInbox.side.eventResolvedBanner':
    'This event has resolved — you can continue here or advance to the next item.',
  'eventInbox.side.daemonIssueTitle': 'Daemon operational alert',
  'eventInbox.side.daemonIssueCode': (v) => `Code: ${v?.['code'] ?? ''}`,
  'eventInbox.side.openDaemonStatus': 'Open Daemon Status',
  'eventInbox.side.liveVoiceUnsupported':
    'Realtime voice sessions open in the main voice workspace.',
  'eventInbox.side.removedWorktreeUnsupported':
    'This session’s worktree was removed on disk.',
};

export const EVENT_INBOX_MESSAGES_ZH: Record<string, MessageEntry> = {
  'eventInbox.navTitle': '事件收件箱',
  'eventInbox.fix': '修复 PR…',
  'eventInbox.fixPrompt': (v) =>
    `核对 ${v?.['pr']} 的最新提交，处理以下问题：${v?.['name']}。验证改动并报告结果。不要合并或撤销评审。`,
  'eventInbox.title': '事件收件箱',
  'eventInbox.subtitle': '按状态跃迁聚合的待办队列，右侧直接处理会话',
  'eventInbox.tab.inbox': '待处理',
  'eventInbox.tab.all': '全部动态',
  'eventInbox.tab.resolved': '已处理',
  'eventInbox.filter.all': '全部',
  'eventInbox.filter.blocking': '阻塞待拍板',
  'eventInbox.filter.error': '报错',
  'eventInbox.filter.completed': '刚完成',
  'eventInbox.filter.pr': 'PR 动态',
  'eventInbox.filter.ops': '后台与运维',
  'eventInbox.searchPlaceholder': '搜索事件、会话、分支、PR 编号…',
  'eventInbox.workspaceAll': '全部工作区',
  'eventInbox.workspaceStandalone': '独立会话',
  'eventInbox.archiveMerged': '归档筛选内已合并会话',
  'eventInbox.releaseIdle': '释放筛选内空闲会话内存',
  'eventInbox.refresh': '刷新',
  'eventInbox.ackVisible': '全部标记已处理',
  'eventInbox.ackVisibleCount': (v) => `标记已处理 (${v?.['count'] ?? 0})`,
  'eventInbox.severity.p0': 'P0 阻塞',
  'eventInbox.severity.p1': 'P1 待办',
  'eventInbox.severity.p2': 'P2 动态',
  'eventInbox.liveEdge': '新跃迁',
  'eventInbox.occurrences': (v) => `×${v?.['count'] ?? 1} 次`,
  'eventInbox.durationSec': (v) => `耗时 ${v?.['seconds'] ?? 0} 秒`,
  'eventInbox.durationMin': (v) => `耗时 ${v?.['minutes'] ?? 0} 分钟`,
  'eventInbox.parentSession': (v) => `父会话：${v?.['name'] ?? ''}`,
  'eventInbox.kind.permission_requested': '等待权限审批',
  'eventInbox.kind.question_asked': '等待回答问题',
  'eventInbox.kind.sub_session_failed': '子会话出错',
  'eventInbox.kind.turn_errored': '回合出错',
  'eventInbox.kind.daemon_issue': 'Daemon 运行告警',
  'eventInbox.kind.pr_attention': (v) => `PR #${v?.['pr'] ?? ''} 需要处理`,
  'eventInbox.kind.sub_session_completed': '子会话刚完成',
  'eventInbox.kind.turn_completed': '回合刚完成',
  'eventInbox.kind.pr_merged_cleanup': (v) =>
    `PR #${v?.['pr'] ?? ''} 已合并，待收尾归档`,
  'eventInbox.kind.pr_ready_to_merge': (v) => `PR #${v?.['pr'] ?? ''} 已可合并`,
  'eventInbox.kind.background_running': '运行中 / 后台任务',
  'eventInbox.kind.session_idle_resident': '常驻内存空闲（可释放）',
  'eventInbox.prTransition': (v) =>
    `变更：${v?.['from'] ?? ''} → ${v?.['to'] ?? ''}`,
  'eventInbox.resolved.auto_resolved': '已自动消解',
  'eventInbox.resolved.acked': '已标记处理',
  'eventInbox.empty.inboxTitle': '当前没有待处理事件',
  'eventInbox.empty.inboxDescription':
    '新的权限审批、回合报错、完成产出或 PR 状态变化会自动浮出到这里。',
  'eventInbox.empty.allTitle': '没有匹配的事件',
  'eventInbox.empty.allDescription':
    '尝试清空搜索关键词或切换工作区与事件分类筛选。',
  'eventInbox.empty.resolvedTitle': '暂无已处理事件',
  'eventInbox.empty.resolvedDescription':
    '自动消解的审批/报错和手工确认的条目会记录在这里。',
  'eventInbox.side.placeholderTitle': '选择左侧事件即可在右侧直接处理',
  'eventInbox.side.placeholderDescription':
    '点击左侧任意事件卡，无需跳出收件箱即可直接在右侧审批、对话、停止或归档。',
  'eventInbox.side.startTriage': '开始处理第一条',
  'eventInbox.side.queuePosition': (v) =>
    `第 ${v?.['current'] ?? 0} / ${v?.['total'] ?? 0} 条`,
  'eventInbox.side.previous': '上一条事件',
  'eventInbox.side.next': '下一条事件',
  'eventInbox.side.doneAndNext': '已处理并下一条',
  'eventInbox.side.doneAndNextHint':
    '标记当前事件已处理并自动切到下一条（Alt+E）',
  'eventInbox.side.ack': '已处理',
  'eventInbox.side.ackHint': '标记该事件已处理',
  'eventInbox.side.stop': '停止',
  'eventInbox.side.release': '释放内存',
  'eventInbox.side.archive': '归档',
  'eventInbox.side.openFull': '主窗口全屏打开',
  'eventInbox.side.close': '关闭右侧面板',
  'eventInbox.side.backToInbox': '返回事件收件箱',
  'eventInbox.side.resizeHandle': '调整事件收件箱与右侧会话分栏宽度',
  'eventInbox.side.actionFailed': (v) => `操作失败：${v?.['error'] ?? ''}`,
  'eventInbox.side.paneError': '右侧会话面板渲染出错',
  'eventInbox.side.eventResolvedBanner':
    '该事件已消解，可继续在此会话跟进，或切换到下一条待办。',
  'eventInbox.side.daemonIssueTitle': 'Daemon 运行告警',
  'eventInbox.side.daemonIssueCode': (v) => `告警码：${v?.['code'] ?? ''}`,
  'eventInbox.side.openDaemonStatus': '打开 Daemon 状态',
  'eventInbox.side.liveVoiceUnsupported':
    '实时语音会话需要在主窗口语音界面中打开。',
  'eventInbox.side.removedWorktreeUnsupported':
    '该会话对应的 worktree 已从磁盘移除。',
};

export const EVENT_INBOX_MESSAGES_ZH_TW: Record<string, MessageEntry> = {
  'eventInbox.navTitle': '事件收件匣',
  'eventInbox.fix': '修復 PR…',
  'eventInbox.fixPrompt': (v) =>
    `核對 ${v?.['pr']} 的最新提交，處理以下問題：${v?.['name']}。驗證變更並報告結果。不要合併或撤銷審查。`,
  'eventInbox.title': '事件收件匣',
  'eventInbox.subtitle': '依狀態變化彙整的待辦佇列，右側直接處理工作階段',
  'eventInbox.tab.inbox': '待處理',
  'eventInbox.tab.all': '全部動態',
  'eventInbox.tab.resolved': '已處理',
  'eventInbox.filter.all': '全部',
  'eventInbox.filter.blocking': '阻塞待確認',
  'eventInbox.filter.error': '錯誤',
  'eventInbox.filter.completed': '剛完成',
  'eventInbox.filter.pr': 'PR 動態',
  'eventInbox.filter.ops': '背景與維運',
  'eventInbox.searchPlaceholder': '搜尋事件、工作階段、分支、PR 編號…',
  'eventInbox.workspaceAll': '全部工作區',
  'eventInbox.workspaceStandalone': '獨立工作階段',
  'eventInbox.archiveMerged': '封存篩選內已合併對話',
  'eventInbox.releaseIdle': '釋放篩選內閒置對話記憶體',
  'eventInbox.refresh': '重新整理',
  'eventInbox.ackVisible': '全部標記已處理',
  'eventInbox.ackVisibleCount': (v) => `標記已處理 (${v?.['count'] ?? 0})`,
  'eventInbox.severity.p0': 'P0 阻塞',
  'eventInbox.severity.p1': 'P1 待辦',
  'eventInbox.severity.p2': 'P2 動態',
  'eventInbox.liveEdge': '新變化',
  'eventInbox.occurrences': (v) => `×${v?.['count'] ?? 1} 次`,
  'eventInbox.durationSec': (v) => `耗時 ${v?.['seconds'] ?? 0} 秒`,
  'eventInbox.durationMin': (v) => `耗時 ${v?.['minutes'] ?? 0} 分鐘`,
  'eventInbox.parentSession': (v) => `父工作階段：${v?.['name'] ?? ''}`,
  'eventInbox.kind.permission_requested': '等待權限核准',
  'eventInbox.kind.question_asked': '等待回覆問題',
  'eventInbox.kind.sub_session_failed': '子工作階段發生錯誤',
  'eventInbox.kind.turn_errored': '回合發生錯誤',
  'eventInbox.kind.daemon_issue': 'Daemon 執行警示',
  'eventInbox.kind.pr_attention': (v) => `PR #${v?.['pr'] ?? ''} 需要處理`,
  'eventInbox.kind.sub_session_completed': '子工作階段剛完成',
  'eventInbox.kind.turn_completed': '回合剛完成',
  'eventInbox.kind.pr_merged_cleanup': (v) =>
    `PR #${v?.['pr'] ?? ''} 已合併，待封存收尾`,
  'eventInbox.kind.pr_ready_to_merge': (v) => `PR #${v?.['pr'] ?? ''} 已可合併`,
  'eventInbox.kind.background_running': '執行中 / 背景工作',
  'eventInbox.kind.session_idle_resident': '常駐記憶體閒置（可釋放）',
  'eventInbox.prTransition': (v) =>
    `狀態變更：${v?.['from'] ?? ''} → ${v?.['to'] ?? ''}`,
  'eventInbox.resolved.auto_resolved': '已自動解除',
  'eventInbox.resolved.acked': '已標記處理',
  'eventInbox.empty.inboxTitle': '目前沒有待處理事件',
  'eventInbox.empty.inboxDescription':
    '新的權限核准、回合錯誤、完成產出或 PR 狀態變化會自動浮現到此處。',
  'eventInbox.empty.allTitle': '沒有符合的事件',
  'eventInbox.empty.allDescription':
    '請嘗試清除搜尋關鍵字，或切換工作區與事件分類篩選。',
  'eventInbox.empty.resolvedTitle': '尚無已處理事件',
  'eventInbox.empty.resolvedDescription':
    '自動解除的核准與錯誤以及手動確認的項目都會記錄在此處。',
  'eventInbox.side.placeholderTitle': '點選左側事件即可於右側直接處理',
  'eventInbox.side.placeholderDescription':
    '點擊左側任意事件卡片，無須離開收件匣即可在右側核准、對話、停止或封存。',
  'eventInbox.side.startTriage': '開始處理第一筆',
  'eventInbox.side.queuePosition': (v) =>
    `第 ${v?.['current'] ?? 0} / ${v?.['total'] ?? 0} 筆`,
  'eventInbox.side.previous': '上一筆事件',
  'eventInbox.side.next': '下一筆事件',
  'eventInbox.side.doneAndNext': '已處理並下一筆',
  'eventInbox.side.doneAndNextHint':
    '標記目前事件已處理並自動前往下一筆（Alt+E）',
  'eventInbox.side.ack': '已處理',
  'eventInbox.side.ackHint': '標記此事件已處理',
  'eventInbox.side.stop': '停止',
  'eventInbox.side.release': '釋放記憶體',
  'eventInbox.side.archive': '封存',
  'eventInbox.side.openFull': '於主視窗全螢幕開啟',
  'eventInbox.side.close': '關閉右側面板',
  'eventInbox.side.backToInbox': '返回事件收件匣',
  'eventInbox.side.resizeHandle': '調整事件收件匣與右側工作階段分欄寬度',
  'eventInbox.side.actionFailed': (v) => `操作失敗：${v?.['error'] ?? ''}`,
  'eventInbox.side.paneError': '右側工作階段面板發生錯誤',
  'eventInbox.side.eventResolvedBanner':
    '此事件已解除，可繼續於此工作階段跟進，或切換至下一筆待辦。',
  'eventInbox.side.daemonIssueTitle': 'Daemon 執行警示',
  'eventInbox.side.daemonIssueCode': (v) => `警示碼：${v?.['code'] ?? ''}`,
  'eventInbox.side.openDaemonStatus': '開啟 Daemon 狀態',
  'eventInbox.side.liveVoiceUnsupported':
    '即時語音工作階段需於主視窗語音介面開啟。',
  'eventInbox.side.removedWorktreeUnsupported':
    '此工作階段的 worktree 已從磁碟移除。',
};

export const EVENT_INBOX_MESSAGES_RU: Record<string, MessageEntry> = {
  'eventInbox.navTitle': 'Входящие события',
  'eventInbox.fix': 'Исправить PR…',
  'eventInbox.fixPrompt': (v) =>
    `Проверь последний коммит ${v?.['pr']}. Устрани проблему: ${v?.['name']}. Проверь изменения и сообщи результат. Не выполняй слияние и не отменяй отзывы.`,
  'eventInbox.title': 'Входящие события',
  'eventInbox.subtitle':
    'Очередь переходов состояний с обработкой сессии справа',
  'eventInbox.tab.inbox': 'Входящие',
  'eventInbox.tab.all': 'Вся активность',
  'eventInbox.tab.resolved': 'Обработанные',
  'eventInbox.filter.all': 'Все',
  'eventInbox.filter.blocking': 'Блокирующие',
  'eventInbox.filter.error': 'Ошибки',
  'eventInbox.filter.completed': 'Завершённые',
  'eventInbox.filter.pr': 'События PR',
  'eventInbox.filter.ops': 'Фон и служба',
  'eventInbox.searchPlaceholder': 'Поиск событий, сессий, веток, PR…',
  'eventInbox.workspaceAll': 'Все рабочие области',
  'eventInbox.workspaceStandalone': 'Автономные',
  'eventInbox.archiveMerged': 'Архивировать видимые сеансы со слитыми PR',
  'eventInbox.releaseIdle': 'Выгрузить видимые неактивные сеансы',
  'eventInbox.refresh': 'Обновить',
  'eventInbox.ackVisible': 'Отметить видимые выполненными',
  'eventInbox.ackVisibleCount': (v) => `Готово (${v?.['count'] ?? 0})`,
  'eventInbox.severity.p0': 'P0 Блокир.',
  'eventInbox.severity.p1': 'P1 Действие',
  'eventInbox.severity.p2': 'P2 Активность',
  'eventInbox.liveEdge': 'Новое',
  'eventInbox.occurrences': (v) => `×${v?.['count'] ?? 1} раз`,
  'eventInbox.durationSec': (v) => `${v?.['seconds'] ?? 0} с`,
  'eventInbox.durationMin': (v) => `${v?.['minutes'] ?? 0} мин`,
  'eventInbox.parentSession': (v) => `Родитель: ${v?.['name'] ?? ''}`,
  'eventInbox.kind.permission_requested': 'Ожидает подтверждения',
  'eventInbox.kind.question_asked': 'Ожидает ответа',
  'eventInbox.kind.sub_session_failed': 'Ошибка подсессии',
  'eventInbox.kind.turn_errored': 'Ошибка хода',
  'eventInbox.kind.daemon_issue': 'Предупреждение демона',
  'eventInbox.kind.pr_attention': (v) =>
    `PR #${v?.['pr'] ?? ''} требует внимания`,
  'eventInbox.kind.sub_session_completed': 'Подсессия завершена',
  'eventInbox.kind.turn_completed': 'Ход завершён',
  'eventInbox.kind.pr_merged_cleanup': (v) =>
    `PR #${v?.['pr'] ?? ''} влит — можно архивировать`,
  'eventInbox.kind.pr_ready_to_merge': (v) =>
    `PR #${v?.['pr'] ?? ''} готов к слиянию`,
  'eventInbox.kind.background_running': 'Активная / фоновая работа',
  'eventInbox.kind.session_idle_resident':
    'В памяти без активности (можно освободить)',
  'eventInbox.prTransition': (v) =>
    `Изменение: ${v?.['from'] ?? ''} → ${v?.['to'] ?? ''}`,
  'eventInbox.resolved.auto_resolved': 'Автоматически закрыто',
  'eventInbox.resolved.acked': 'Отмечено выполненным',
  'eventInbox.empty.inboxTitle': 'Входящих событий нет',
  'eventInbox.empty.inboxDescription':
    'Новые запросы разрешений, ошибки, завершения ходов и сигналы PR появятся здесь автоматически.',
  'eventInbox.empty.allTitle': 'Нет подходящих событий',
  'eventInbox.empty.allDescription':
    'Очистите поиск или измените фильтры рабочей области и категории.',
  'eventInbox.empty.resolvedTitle': 'Обработанных событий пока нет',
  'eventInbox.empty.resolvedDescription':
    'Закрытые подтверждения, устранённые ошибки и отмеченные события будут показаны здесь.',
  'eventInbox.side.placeholderTitle': 'Выберите событие для обработки справа',
  'eventInbox.side.placeholderDescription':
    'Нажмите на карточку события слева, чтобы сразу работать с сессией справа, не покидая очередь.',
  'eventInbox.side.startTriage': 'Начать разбор',
  'eventInbox.side.queuePosition': (v) =>
    `${v?.['current'] ?? 0} из ${v?.['total'] ?? 0}`,
  'eventInbox.side.previous': 'Предыдущее событие',
  'eventInbox.side.next': 'Следующее событие',
  'eventInbox.side.doneAndNext': 'Готово и далее',
  'eventInbox.side.doneAndNextHint':
    'Отметить текущее событие выполненным и перейти к следующему (Alt+E)',
  'eventInbox.side.ack': 'Готово',
  'eventInbox.side.ackHint': 'Отметить событие выполненным',
  'eventInbox.side.stop': 'Остановить',
  'eventInbox.side.release': 'Освободить',
  'eventInbox.side.archive': 'Архивировать',
  'eventInbox.side.openFull': 'Открыть в основном окне',
  'eventInbox.side.close': 'Закрыть панель',
  'eventInbox.side.backToInbox': 'Назад к событиям',
  'eventInbox.side.resizeHandle':
    'Изменить ширину списка событий и панели сессии',
  'eventInbox.side.actionFailed': (v) =>
    `Ошибка действия: ${v?.['error'] ?? ''}`,
  'eventInbox.side.paneError': 'Ошибка отображения панели сессии',
  'eventInbox.side.eventResolvedBanner':
    'Событие уже закрыто — можно продолжить здесь или перейти к следующему.',
  'eventInbox.side.daemonIssueTitle': 'Предупреждение демона',
  'eventInbox.side.daemonIssueCode': (v) => `Код: ${v?.['code'] ?? ''}`,
  'eventInbox.side.openDaemonStatus': 'Открыть статус демона',
  'eventInbox.side.liveVoiceUnsupported':
    'Голосовые сессии в реальном времени открываются в основном окне.',
  'eventInbox.side.removedWorktreeUnsupported':
    'Рабочее дерево этой сессии удалено с диска.',
};

export const EVENT_INBOX_MESSAGES_AR: Record<string, MessageEntry> = {
  'eventInbox.navTitle': 'صندوق الأحداث',
  'eventInbox.fix': 'إصلاح طلب السحب…',
  'eventInbox.fixPrompt': (v) =>
    `تحقق من أحدث تغيير في ${v?.['pr']} وعالج المشكلة: ${v?.['name']}. اختبر التغييرات وأبلغ بالنتيجة. لا تدمج ولا ترفض المراجعات.`,
  'eventInbox.title': 'صندوق الأحداث',
  'eventInbox.subtitle':
    'قائمة فرز لتغيّرات الحالة مع معالجة الجلسة مباشرة في اللوحة الجانبية',
  'eventInbox.tab.inbox': 'الوارد',
  'eventInbox.tab.all': 'كل النشاط',
  'eventInbox.tab.resolved': 'المُعالَجة',
  'eventInbox.filter.all': 'الكل',
  'eventInbox.filter.blocking': 'حرج',
  'eventInbox.filter.error': 'أخطاء',
  'eventInbox.filter.completed': 'مكتملة',
  'eventInbox.filter.pr': 'طلبات السحب',
  'eventInbox.filter.ops': 'الخلفية والتشغيل',
  'eventInbox.searchPlaceholder': 'ابحث في الأحداث والجلسات والفروع وPR…',
  'eventInbox.workspaceAll': 'كل مساحات العمل',
  'eventInbox.workspaceStandalone': 'مستقلة',
  'eventInbox.archiveMerged': 'أرشفة الجلسات الظاهرة ذات الطلبات المدمجة',
  'eventInbox.releaseIdle': 'تحرير ذاكرة الجلسات الخاملة الظاهرة',
  'eventInbox.refresh': 'تحديث',
  'eventInbox.ackVisible': 'تحديد الظاهر كمُنجَز',
  'eventInbox.ackVisibleCount': (v) => `تم (${v?.['count'] ?? 0})`,
  'eventInbox.severity.p0': 'P0 حرج',
  'eventInbox.severity.p1': 'P1 إجراء',
  'eventInbox.severity.p2': 'P2 نشاط',
  'eventInbox.liveEdge': 'جديد',
  'eventInbox.occurrences': (v) => `×${v?.['count'] ?? 1} مرة`,
  'eventInbox.durationSec': (v) => `${v?.['seconds'] ?? 0} ث`,
  'eventInbox.durationMin': (v) => `${v?.['minutes'] ?? 0} د`,
  'eventInbox.parentSession': (v) => `الجلسة الأم: ${v?.['name'] ?? ''}`,
  'eventInbox.kind.permission_requested': 'بانتظار الموافقة',
  'eventInbox.kind.question_asked': 'بانتظار الإجابة',
  'eventInbox.kind.sub_session_failed': 'فشل جلسة فرعية',
  'eventInbox.kind.turn_errored': 'فشل الجولة',
  'eventInbox.kind.daemon_issue': 'تنبيه الخدمة الخلفية',
  'eventInbox.kind.pr_attention': (v) =>
    `طلب السحب #${v?.['pr'] ?? ''} يتطلب إجراءً`,
  'eventInbox.kind.sub_session_completed': 'اكتملت جلسة فرعية',
  'eventInbox.kind.turn_completed': 'اكتملت الجولة',
  'eventInbox.kind.pr_merged_cleanup': (v) =>
    `تم دمج #${v?.['pr'] ?? ''} — جاهز للأرشفة`,
  'eventInbox.kind.pr_ready_to_merge': (v) =>
    `طلب السحب #${v?.['pr'] ?? ''} جاهز للدمج`,
  'eventInbox.kind.background_running': 'عمل نشط / في الخلفية',
  'eventInbox.kind.session_idle_resident': 'خامل في الذاكرة (قابل للتحرير)',
  'eventInbox.prTransition': (v) =>
    `التغيّر: ${v?.['from'] ?? ''} → ${v?.['to'] ?? ''}`,
  'eventInbox.resolved.auto_resolved': 'حُلّ تلقائياً',
  'eventInbox.resolved.acked': 'مُحدَّد كمُنجَز',
  'eventInbox.empty.inboxTitle': 'صندوق الأحداث فارغ',
  'eventInbox.empty.inboxDescription':
    'ستظهر هنا تلقائياً طلبات الموافقة والأخطاء والجولات المكتملة وتنبيهات PR الجديدة.',
  'eventInbox.empty.allTitle': 'لا توجد أحداث مطابقة',
  'eventInbox.empty.allDescription':
    'جرّب مسح نص البحث أو تغيير مرشح مساحة العمل والفئة.',
  'eventInbox.empty.resolvedTitle': 'لا توجد أحداث مُعالَجة بعد',
  'eventInbox.empty.resolvedDescription':
    'ستظهر هنا الموافقات والأخطاء المحلولة والعناصر المُنجَزة.',
  'eventInbox.side.placeholderTitle': 'اختر حدثاً لمعالجته مباشرة هنا',
  'eventInbox.side.placeholderDescription':
    'اضغط على أي بطاقة حدث لمعاينة الجلسة والتفاعل معها دون مغادرة صندوق الأحداث.',
  'eventInbox.side.startTriage': 'بدء الفرز',
  'eventInbox.side.queuePosition': (v) =>
    `${v?.['current'] ?? 0} من ${v?.['total'] ?? 0}`,
  'eventInbox.side.previous': 'الحدث السابق',
  'eventInbox.side.next': 'الحدث التالي',
  'eventInbox.side.doneAndNext': 'تم والتالي',
  'eventInbox.side.doneAndNextHint':
    'تحديد هذا الحدث كمُنجَز والانتقال إلى التالي (Alt+E)',
  'eventInbox.side.ack': 'تم',
  'eventInbox.side.ackHint': 'تحديد هذا الحدث كمُنجَز',
  'eventInbox.side.stop': 'إيقاف',
  'eventInbox.side.release': 'تحرير الذاكرة',
  'eventInbox.side.archive': 'أرشفة',
  'eventInbox.side.openFull': 'فتح في العرض الرئيسي',
  'eventInbox.side.close': 'إغلاق اللوحة',
  'eventInbox.side.backToInbox': 'العودة إلى صندوق الأحداث',
  'eventInbox.side.resizeHandle': 'تغيير عرض صندوق الأحداث ولوحة الجلسة',
  'eventInbox.side.actionFailed': (v) => `فشل الإجراء: ${v?.['error'] ?? ''}`,
  'eventInbox.side.paneError': 'حدث خطأ في لوحة الجلسة',
  'eventInbox.side.eventResolvedBanner':
    'تم حلّ هذا الحدث — يمكنك المتابعة هنا أو الانتقال إلى التالي.',
  'eventInbox.side.daemonIssueTitle': 'تنبيه تشغيل الخدمة الخلفية',
  'eventInbox.side.daemonIssueCode': (v) => `الرمز: ${v?.['code'] ?? ''}`,
  'eventInbox.side.openDaemonStatus': 'فتح حالة الخدمة',
  'eventInbox.side.liveVoiceUnsupported':
    'تُفتح جلسات الصوت الفوري في نافذة الصوت الرئيسية.',
  'eventInbox.side.removedWorktreeUnsupported':
    'تمت إزالة شجرة العمل لهذه الجلسة من القرص.',
};
