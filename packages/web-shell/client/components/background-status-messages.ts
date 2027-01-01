/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

type MessageEntry =
  | string
  | ((vars?: Record<string, string | number>) => string);

export const BACKGROUND_STATUS_MESSAGES_EN: Record<string, MessageEntry> = {
  'bgStatus.sidebar.bgOnlyShort': 'BG',
  'bgStatus.sidebar.bgOnlyAria': 'Main chat idle · Background tasks running',
  'bgStatus.sidebar.concurrentShort': '+BG',
  'bgStatus.sidebar.concurrentAria': 'Background tasks also running',
  'bgStatus.details.lastChat': (v) => `Last chat · ${v?.time ?? ''}`,
  'bgStatus.details.mainChatIdle': 'Main chat idle',
  'bgStatus.details.mainChatRunning': 'Main chat running',
  'bgStatus.composer.backgroundIdleTag': 'BG',
  'bgStatus.composer.backgroundIdleAria':
    'Main chat idle · background task running',
  'bgStatus.composer.stopAria': (v) => `Stop ${v?.label ?? ''}`,
  'bgStatus.composer.cancelConfirmAria': 'Cancel stop confirmation',
  'bgStatus.composer.stopping': 'Stopping…',
  'bgStatus.composer.stopFailed': 'Could not stop task.',
  'bgStatus.shellCard.fallback': (v) => `Background shell · ${v?.id ?? ''}`,
  'bgStatus.shellCard.openDetails': 'Open output & controls',
  'bgStatus.shellCard.opening': 'Opening…',
  'bgStatus.shellCard.unavailable': 'Live shell details unavailable',
  'bgStatus.shellCard.idLabel': 'ID',
  'bgStatus.subagent.blocking': 'blocking',
  'bgStatus.subagent.blockingAria': 'Blocking the active turn',
  'bgStatus.subagent.locateInChat': 'Locate in chat',
  'bgStatus.subagent.tokensBreakdown': (v) =>
    `${v?.total ?? ''} tokens (in ${v?.input ?? ''} · out ${v?.output ?? ''}${v?.cached ? ` · cache ${v.cached}` : ''})`,
  'bgStatus.subagent.pausedFallback':
    'This subagent is paused and cannot resume automatically.',
  'bgStatus.subagent.abandoning': 'Abandoning…',
  'bgStatus.subagent.abandonFailed': 'Could not abandon paused agent.',
};
export const BACKGROUND_STATUS_MESSAGES_JA: Record<string, MessageEntry> = {
  'bgStatus.sidebar.bgOnlyShort': 'BG',
  'bgStatus.sidebar.bgOnlyAria':
    'メインチャット待機中 · バックグラウンドタスク実行中',
  'bgStatus.sidebar.concurrentShort': '+BG',
  'bgStatus.sidebar.concurrentAria': 'バックグラウンドタスクも実行中',
  'bgStatus.details.lastChat': (v) => `前回のチャット · ${v?.time ?? ''}`,
  'bgStatus.details.mainChatIdle': 'メインチャット待機中',
  'bgStatus.details.mainChatRunning': 'メインチャット実行中',
  'bgStatus.composer.backgroundIdleTag': 'BG',
  'bgStatus.composer.backgroundIdleAria':
    'メインチャット待機中 · バックグラウンドタスク実行中',
  'bgStatus.composer.stopAria': (v) => `停止: ${v?.label ?? ''}`,
  'bgStatus.composer.cancelConfirmAria': '停止の確認をキャンセル',
  'bgStatus.composer.stopping': '停止中…',
  'bgStatus.composer.stopFailed': 'タスクを停止できませんでした。',
  'bgStatus.shellCard.fallback': (v) =>
    `バックグラウンドシェル · ${v?.id ?? ''}`,
  'bgStatus.shellCard.openDetails': '出力とコントロールを開く',
  'bgStatus.shellCard.opening': '開いています…',
  'bgStatus.shellCard.unavailable': 'ライブシェルの詳細は利用できません',
  'bgStatus.shellCard.idLabel': 'ID',
  'bgStatus.subagent.blocking': 'ブロック中',
  'bgStatus.subagent.blockingAria': '実行中のターンをブロックしています',
  'bgStatus.subagent.locateInChat': 'チャット内の該当箇所に移動',
  'bgStatus.subagent.tokensBreakdown': (v) =>
    `${v?.total ?? ''} トークン(入力 ${v?.input ?? ''} · 出力 ${v?.output ?? ''}${v?.cached ? ` · キャッシュ ${v.cached}` : ''})`,
  'bgStatus.subagent.pausedFallback':
    'このサブエージェントは一時停止中で、自動的には再開できません。',
  'bgStatus.subagent.abandoning': '破棄中…',
  'bgStatus.subagent.abandonFailed':
    '一時停止中のエージェントを破棄できませんでした。',
};

export const BACKGROUND_STATUS_MESSAGES_ZH: Record<string, MessageEntry> = {
  'bgStatus.sidebar.bgOnlyShort': '后台',
  'bgStatus.sidebar.bgOnlyAria': '主对话空闲 · 后台任务运行中',
  'bgStatus.sidebar.concurrentShort': '+后台',
  'bgStatus.sidebar.concurrentAria': '同时有后台任务运行中',
  'bgStatus.details.lastChat': (v) => `上次对话 · ${v?.time ?? ''}`,
  'bgStatus.details.mainChatIdle': '主对话空闲',
  'bgStatus.details.mainChatRunning': '主对话执行中',
  'bgStatus.composer.backgroundIdleTag': '后台',
  'bgStatus.composer.backgroundIdleAria': '主对话空闲 · 后台任务运行中',
  'bgStatus.composer.stopAria': (v) => `停止 ${v?.label ?? ''}`,
  'bgStatus.composer.cancelConfirmAria': '取消停止确认',
  'bgStatus.composer.stopping': '正在停止…',
  'bgStatus.composer.stopFailed': '无法停止该任务。',
  'bgStatus.shellCard.fallback': (v) => `后台 Shell · ${v?.id ?? ''}`,
  'bgStatus.shellCard.openDetails': '查看输出与控制',
  'bgStatus.shellCard.opening': '正在打开…',
  'bgStatus.shellCard.unavailable': '实时 Shell 详情不可用',
  'bgStatus.shellCard.idLabel': 'ID',
  'bgStatus.subagent.blocking': '阻塞中',
  'bgStatus.subagent.blockingAria': '正在阻塞当前回合',
  'bgStatus.subagent.locateInChat': '在主对话中定位',
  'bgStatus.subagent.tokensBreakdown': (v) =>
    `${v?.total ?? ''} tokens（输入 ${v?.input ?? ''} · 输出 ${v?.output ?? ''}${v?.cached ? ` · 缓存 ${v.cached}` : ''}）`,
  'bgStatus.subagent.pausedFallback': '该子代理已暂停，无法自动恢复。',
  'bgStatus.subagent.abandoning': '正在放弃…',
  'bgStatus.subagent.abandonFailed': '无法放弃已暂停的子代理。',
};

export const BACKGROUND_STATUS_MESSAGES_ZH_TW: Record<string, MessageEntry> = {
  'bgStatus.sidebar.bgOnlyShort': '背景',
  'bgStatus.sidebar.bgOnlyAria': '主對話空閒 · 背景任務執行中',
  'bgStatus.sidebar.concurrentShort': '+背景',
  'bgStatus.sidebar.concurrentAria': '同時有背景任務執行中',
  'bgStatus.details.lastChat': (v) => `上次對話 · ${v?.time ?? ''}`,
  'bgStatus.details.mainChatIdle': '主對話空閒',
  'bgStatus.details.mainChatRunning': '主對話執行中',
  'bgStatus.composer.backgroundIdleTag': '背景',
  'bgStatus.composer.backgroundIdleAria': '主對話空閒 · 背景任務執行中',
  'bgStatus.composer.stopAria': (v) => `停止 ${v?.label ?? ''}`,
  'bgStatus.composer.cancelConfirmAria': '取消停止確認',
  'bgStatus.composer.stopping': '正在停止…',
  'bgStatus.composer.stopFailed': '無法停止此任務。',
  'bgStatus.shellCard.fallback': (v) => `背景 Shell · ${v?.id ?? ''}`,
  'bgStatus.shellCard.openDetails': '檢視輸出與控制',
  'bgStatus.shellCard.opening': '正在開啟…',
  'bgStatus.shellCard.unavailable': '即時 Shell 詳情不可用',
  'bgStatus.shellCard.idLabel': 'ID',
  'bgStatus.subagent.blocking': '阻塞中',
  'bgStatus.subagent.blockingAria': '正在阻塞目前回合',
  'bgStatus.subagent.locateInChat': '在主對話中定位',
  'bgStatus.subagent.tokensBreakdown': (v) =>
    `${v?.total ?? ''} tokens（輸入 ${v?.input ?? ''} · 輸出 ${v?.output ?? ''}${v?.cached ? ` · 快取 ${v.cached}` : ''}）`,
  'bgStatus.subagent.pausedFallback': '此子代理已暫停，無法自動恢復。',
  'bgStatus.subagent.abandoning': '正在放棄…',
  'bgStatus.subagent.abandonFailed': '無法放棄已暫停的子代理。',
};

export const BACKGROUND_STATUS_MESSAGES_RU: Record<string, MessageEntry> = {
  'bgStatus.sidebar.bgOnlyShort': 'Фон',
  'bgStatus.sidebar.bgOnlyAria':
    'Основной чат свободен · Выполняются фоновые задачи',
  'bgStatus.sidebar.concurrentShort': '+Фон',
  'bgStatus.sidebar.concurrentAria': 'Также выполняются фоновые задачи',
  'bgStatus.details.lastChat': (v) => `Последний чат · ${v?.time ?? ''}`,
  'bgStatus.details.mainChatIdle': 'Основной чат свободен',
  'bgStatus.details.mainChatRunning': 'Основной чат активен',
  'bgStatus.composer.backgroundIdleTag': 'Фон',
  'bgStatus.composer.backgroundIdleAria':
    'Основной чат свободен · выполняется фоновая задача',
  'bgStatus.composer.stopAria': (v) => `Остановить ${v?.label ?? ''}`,
  'bgStatus.composer.cancelConfirmAria': 'Отменить подтверждение остановки',
  'bgStatus.composer.stopping': 'Остановка…',
  'bgStatus.composer.stopFailed': 'Не удалось остановить задачу.',
  'bgStatus.shellCard.fallback': (v) => `Фоновый Shell · ${v?.id ?? ''}`,
  'bgStatus.shellCard.openDetails': 'Открыть вывод и управление',
  'bgStatus.shellCard.opening': 'Открытие…',
  'bgStatus.shellCard.unavailable': 'Данные оболочки недоступны',
  'bgStatus.shellCard.idLabel': 'ID',
  'bgStatus.subagent.blocking': 'блокирующий',
  'bgStatus.subagent.blockingAria': 'Блокирует текущий ход',
  'bgStatus.subagent.locateInChat': 'Найти в чате',
  'bgStatus.subagent.tokensBreakdown': (v) =>
    `${v?.total ?? ''} ток. (вх ${v?.input ?? ''} · исх ${v?.output ?? ''}${v?.cached ? ` · кэш ${v.cached}` : ''})`,
  'bgStatus.subagent.pausedFallback':
    'Этот субагент приостановлен и не может возобновиться автоматически.',
  'bgStatus.subagent.abandoning': 'Отмена…',
  'bgStatus.subagent.abandonFailed':
    'Не удалось отменить приостановленный агент.',
};

export const BACKGROUND_STATUS_MESSAGES_AR: Record<string, MessageEntry> = {
  'bgStatus.sidebar.bgOnlyShort': 'خلفية',
  'bgStatus.sidebar.bgOnlyAria':
    'المحادثة الرئيسية خاملة · مهام الخلفية قيد التشغيل',
  'bgStatus.sidebar.concurrentShort': '+خلفية',
  'bgStatus.sidebar.concurrentAria': 'تعمل مهام خلفية أيضاً',
  'bgStatus.details.lastChat': (v) => `آخر محادثة · ${v?.time ?? ''}`,
  'bgStatus.details.mainChatIdle': 'المحادثة الرئيسية خاملة',
  'bgStatus.details.mainChatRunning': 'المحادثة الرئيسية نشطة',
  'bgStatus.composer.backgroundIdleTag': 'خلفية',
  'bgStatus.composer.backgroundIdleAria':
    'المحادثة الرئيسية خاملة · مهمة خلفية قيد التشغيل',
  'bgStatus.composer.stopAria': (v) => `إيقاف ${v?.label ?? ''}`,
  'bgStatus.composer.cancelConfirmAria': 'إلغاء تأكيد الإيقاف',
  'bgStatus.composer.stopping': 'جارٍ الإيقاف…',
  'bgStatus.composer.stopFailed': 'تعذر إيقاف المهمة.',
  'bgStatus.shellCard.fallback': (v) => `صدفة خلفية · ${v?.id ?? ''}`,
  'bgStatus.shellCard.openDetails': 'عرض المخرجات والتحكم',
  'bgStatus.shellCard.opening': 'جارٍ الفتح…',
  'bgStatus.shellCard.unavailable': 'تفاصيل الصدفة المباشرة غير متاحة',
  'bgStatus.shellCard.idLabel': 'المعرّف',
  'bgStatus.subagent.blocking': 'حاجب',
  'bgStatus.subagent.blockingAria': 'يحجب الدور النشط',
  'bgStatus.subagent.locateInChat': 'تحديد الموقع في المحادثة',
  'bgStatus.subagent.tokensBreakdown': (v) =>
    `${v?.total ?? ''} رمز (دخل ${v?.input ?? ''} · خرج ${v?.output ?? ''}${v?.cached ? ` · مخبأ ${v.cached}` : ''})`,
  'bgStatus.subagent.pausedFallback':
    'هذا الوكيل الفرعي متوقف مؤقتاً ولا يمكنه الاستئناف تلقائياً.',
  'bgStatus.subagent.abandoning': 'جارٍ الإلغاء…',
  'bgStatus.subagent.abandonFailed': 'تعذر إلغاء الوكيل المتوقف مؤقتاً.',
};
