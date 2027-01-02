/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

type MessageEntry =
  | string
  | ((vars?: Record<string, string | number>) => string);

/**
 * Interactive-only strings for the Daemon cleanup controls and status summary.
 * Replaced with `daemon-cleanup-messages.transcript-stub.ts` during
 * `--mode transcript` builds so `/export html` stays lean.
 */
export const DAEMON_CLEANUP_MESSAGES_EN: Record<string, MessageEntry> = {
  'daemon.cleanup.title': 'Automatic cleanup',
  'daemon.cleanup.enabled': 'Automatic cleanup',
  'daemon.cleanup.enabledOn': 'Enabled',
  'daemon.cleanup.enabledOff': 'Disabled',
  'daemon.cleanup.state': 'State',
  'daemon.cleanup.stateRunning': 'Running',
  'daemon.cleanup.stateIdle': 'Idle',
  'daemon.cleanup.interval': 'Interval',
  'daemon.cleanup.lastRun': 'Last run',
  'daemon.cleanup.neverRun': 'Never',
  'daemon.cleanup.reason.scheduled': 'Scheduled',
  'daemon.cleanup.reason.pressure': 'Disk pressure',
  'daemon.cleanup.reason.manual': 'Manual',
  'daemon.cleanup.lastRunValue': (v) =>
    `${v?.['reason'] ?? ''} · ${v?.['finishedAt'] ?? ''}`,
  'daemon.cleanup.removed': 'Removed',
  'daemon.cleanup.reclaimed': 'Reclaimed',
  'daemon.cleanup.errors': 'Errors',
  'daemon.cleanup.categories': 'Categories to clean',
  'daemon.cleanup.category.tool-results': 'Tool results',
  'daemon.cleanup.category.updates': 'Old update versions',
  'daemon.cleanup.category.agent-worktrees': 'Stale agent worktrees',
  'daemon.cleanup.dryRun': 'Preview reclaimable space (dry run)',
  'daemon.cleanup.dryRunning': 'Previewing…',
  'daemon.cleanup.run': 'Run cleanup',
  'daemon.cleanup.runBusy': 'Cleaning…',
  'daemon.cleanup.confirmTitle': 'Confirm cleanup',
  'daemon.cleanup.confirmBody':
    'This permanently deletes the selected caches and stale worktrees. Review the dry-run preview before continuing.',
  'daemon.cleanup.confirmDryRun': (v) =>
    `Last dry run estimated ${v?.['bytes'] ?? ''} reclaimable across ${v?.['removed'] ?? 0} item(s).`,
  'daemon.cleanup.confirmButton': 'Confirm cleanup',
  'daemon.cleanup.cancel': 'Cancel',
  'daemon.cleanup.previewTitle': 'Dry-run preview',
  'daemon.cleanup.resultTitle': 'Cleanup result',
  'daemon.cleanup.summary': (v) =>
    `${v?.['removed'] ?? 0} removed · ${v?.['bytes'] ?? ''} reclaimed · ${v?.['errors'] ?? 0} errors`,
  'daemon.cleanup.skipped': (v) => `Skipped: ${v?.['reason'] ?? ''}`,
  'daemon.cleanup.errorPermission':
    'Cleanup requires the primary daemon connection and its runtime credential.',
  'daemon.cleanup.errorInProgress':
    'A cleanup pass is already running. Wait for it to finish and try again.',
  'daemon.cleanup.errorGeneric': (v) => `Cleanup failed: ${v?.['error'] ?? ''}`,
  'daemon.cleanup.selectAtLeastOne': 'Select at least one category.',
  'daemon.cleanup.scopeNote':
    'Automatic cleanup covers ephemeral agent-worktrees only, not session .qwen/worktrees.',
  'daemon.cleanup.worktreesShortcut': 'Clean up worktrees',
};
export const DAEMON_CLEANUP_MESSAGES_JA: Record<string, MessageEntry> = {
  'daemon.cleanup.title': '自動クリーンアップ',
  'daemon.cleanup.enabled': '自動クリーンアップ',
  'daemon.cleanup.enabledOn': '有効',
  'daemon.cleanup.enabledOff': '無効',
  'daemon.cleanup.state': '状態',
  'daemon.cleanup.stateRunning': '実行中',
  'daemon.cleanup.stateIdle': 'アイドル',
  'daemon.cleanup.interval': '間隔',
  'daemon.cleanup.lastRun': '前回の実行',
  'daemon.cleanup.neverRun': 'なし',
  'daemon.cleanup.reason.scheduled': 'スケジュール済み',
  'daemon.cleanup.reason.pressure': 'ディスク逼迫',
  'daemon.cleanup.reason.manual': '手動',
  'daemon.cleanup.lastRunValue': (v) =>
    `${v?.['reason'] ?? ''} · ${v?.['finishedAt'] ?? ''}`,
  'daemon.cleanup.removed': '削除済み',
  'daemon.cleanup.reclaimed': '回収済み',
  'daemon.cleanup.errors': 'エラー',
  'daemon.cleanup.categories': 'クリーンアップするカテゴリ',
  'daemon.cleanup.category.tool-results': 'ツール結果',
  'daemon.cleanup.category.updates': '過去の更新バージョン',
  'daemon.cleanup.category.agent-worktrees': '古いエージェントのワークツリー',
  'daemon.cleanup.dryRun': '回収可能な容量をプレビュー (ドライラン)',
  'daemon.cleanup.dryRunning': 'プレビュー中…',
  'daemon.cleanup.run': 'クリーンアップを実行',
  'daemon.cleanup.runBusy': 'クリーンアップ中…',
  'daemon.cleanup.confirmTitle': 'クリーンアップの確認',
  'daemon.cleanup.confirmBody':
    '選択したキャッシュと古いワークツリーを完全に削除します。続行する前にドライランのプレビューを確認してください。',
  'daemon.cleanup.confirmDryRun': (v) =>
    `前回のドライランでの推定 ${v?.['bytes'] ?? ''} 回収可能、対象 ${v?.['removed'] ?? 0} 件。`,
  'daemon.cleanup.confirmButton': 'クリーンアップの確認',
  'daemon.cleanup.cancel': 'キャンセル',
  'daemon.cleanup.previewTitle': 'ドライランのプレビュー',
  'daemon.cleanup.resultTitle': 'クリーンアップ結果',
  'daemon.cleanup.summary': (v) =>
    `${v?.['removed'] ?? 0} 削除済み · ${v?.['bytes'] ?? ''} 回収済み · ${v?.['errors'] ?? 0} 件のエラー`,
  'daemon.cleanup.skipped': (v) => `スキップ: ${v?.['reason'] ?? ''}`,
  'daemon.cleanup.errorPermission':
    'クリーンアップにはプライマリデーモンへの接続とその実行時認証情報が必要です。',
  'daemon.cleanup.errorInProgress':
    'クリーンアップ処理が既に実行中です。完了を待ってから再試行してください。',
  'daemon.cleanup.errorGeneric': (v) =>
    `クリーンアップに失敗しました: ${v?.['error'] ?? ''}`,
  'daemon.cleanup.selectAtLeastOne': 'カテゴリを 1 つ以上選択してください。',
  'daemon.cleanup.scopeNote':
    '自動クリーンアップの対象は一時エージェント worktree のみで、セッションの .qwen/worktrees は対象外です。',
  'daemon.cleanup.worktreesShortcut': 'ワークツリーをクリーンアップ',
};

export const DAEMON_CLEANUP_MESSAGES_ZH: Record<string, MessageEntry> = {
  'daemon.cleanup.title': '自动清理',
  'daemon.cleanup.enabled': '自动清理',
  'daemon.cleanup.enabledOn': '已启用',
  'daemon.cleanup.enabledOff': '已停用',
  'daemon.cleanup.state': '状态',
  'daemon.cleanup.stateRunning': '运行中',
  'daemon.cleanup.stateIdle': '空闲',
  'daemon.cleanup.interval': '周期',
  'daemon.cleanup.lastRun': '上次运行',
  'daemon.cleanup.neverRun': '从未运行',
  'daemon.cleanup.reason.scheduled': '定时',
  'daemon.cleanup.reason.pressure': '磁盘压力',
  'daemon.cleanup.reason.manual': '手动',
  'daemon.cleanup.lastRunValue': (v) =>
    `${v?.['reason'] ?? ''} · ${v?.['finishedAt'] ?? ''}`,
  'daemon.cleanup.removed': '已删除',
  'daemon.cleanup.reclaimed': '已释放',
  'daemon.cleanup.errors': '错误',
  'daemon.cleanup.categories': '清理分类',
  'daemon.cleanup.category.tool-results': '工具结果',
  'daemon.cleanup.category.updates': '旧更新版本',
  'daemon.cleanup.category.agent-worktrees': '过期代理工作树',
  'daemon.cleanup.dryRun': '预览可回收空间（模拟运行）',
  'daemon.cleanup.dryRunning': '预览中…',
  'daemon.cleanup.run': '执行清理',
  'daemon.cleanup.runBusy': '清理中…',
  'daemon.cleanup.confirmTitle': '确认清理',
  'daemon.cleanup.confirmBody':
    '将永久删除所选缓存与过期工作树。继续前请先查看模拟运行预览。',
  'daemon.cleanup.confirmDryRun': (v) =>
    `最近一次模拟运行预计可回收 ${v?.['bytes'] ?? ''}，共 ${v?.['removed'] ?? 0} 项。`,
  'daemon.cleanup.confirmButton': '确认清理',
  'daemon.cleanup.cancel': '取消',
  'daemon.cleanup.previewTitle': '模拟运行预览',
  'daemon.cleanup.resultTitle': '清理结果',
  'daemon.cleanup.summary': (v) =>
    `已删除 ${v?.['removed'] ?? 0} · 已释放 ${v?.['bytes'] ?? ''} · ${v?.['errors'] ?? 0} 个错误`,
  'daemon.cleanup.skipped': (v) => `已跳过：${v?.['reason'] ?? ''}`,
  'daemon.cleanup.errorPermission': '清理操作需要主 Daemon 连接与运行时凭据。',
  'daemon.cleanup.errorInProgress':
    '已有清理任务正在执行，请等待其完成后再试。',
  'daemon.cleanup.errorGeneric': (v) => `清理失败：${v?.['error'] ?? ''}`,
  'daemon.cleanup.selectAtLeastOne': '请至少选择一个分类。',
  'daemon.cleanup.scopeNote':
    '自动清理仅覆盖临时 agent-worktrees，不清理会话 .qwen/worktrees。',
  'daemon.cleanup.worktreesShortcut': '清理工作树',
};

export const DAEMON_CLEANUP_MESSAGES_ZH_TW: Record<string, MessageEntry> = {
  'daemon.cleanup.title': '自動清理',
  'daemon.cleanup.enabled': '自動清理',
  'daemon.cleanup.enabledOn': '已啟用',
  'daemon.cleanup.enabledOff': '已停用',
  'daemon.cleanup.state': '狀態',
  'daemon.cleanup.stateRunning': '執行中',
  'daemon.cleanup.stateIdle': '閒置',
  'daemon.cleanup.interval': '週期',
  'daemon.cleanup.lastRun': '上次執行',
  'daemon.cleanup.neverRun': '從未執行',
  'daemon.cleanup.reason.scheduled': '排程',
  'daemon.cleanup.reason.pressure': '磁碟壓力',
  'daemon.cleanup.reason.manual': '手動',
  'daemon.cleanup.lastRunValue': (v) =>
    `${v?.['reason'] ?? ''} · ${v?.['finishedAt'] ?? ''}`,
  'daemon.cleanup.removed': '已刪除',
  'daemon.cleanup.reclaimed': '已釋放',
  'daemon.cleanup.errors': '錯誤',
  'daemon.cleanup.categories': '清理分類',
  'daemon.cleanup.category.tool-results': '工具結果',
  'daemon.cleanup.category.updates': '舊更新版本',
  'daemon.cleanup.category.agent-worktrees': '過期代理工作樹',
  'daemon.cleanup.dryRun': '預覽可回收空間（模擬執行）',
  'daemon.cleanup.dryRunning': '預覽中…',
  'daemon.cleanup.run': '執行清理',
  'daemon.cleanup.runBusy': '清理中…',
  'daemon.cleanup.confirmTitle': '確認清理',
  'daemon.cleanup.confirmBody':
    '將永久刪除所選快取與過期工作樹。繼續前請先檢視模擬執行預覽。',
  'daemon.cleanup.confirmDryRun': (v) =>
    `最近一次模擬執行預計可回收 ${v?.['bytes'] ?? ''}，共 ${v?.['removed'] ?? 0} 項。`,
  'daemon.cleanup.confirmButton': '確認清理',
  'daemon.cleanup.cancel': '取消',
  'daemon.cleanup.previewTitle': '模擬執行預覽',
  'daemon.cleanup.resultTitle': '清理結果',
  'daemon.cleanup.summary': (v) =>
    `已刪除 ${v?.['removed'] ?? 0} · 已釋放 ${v?.['bytes'] ?? ''} · ${v?.['errors'] ?? 0} 個錯誤`,
  'daemon.cleanup.skipped': (v) => `已略過：${v?.['reason'] ?? ''}`,
  'daemon.cleanup.errorPermission':
    '清理操作需要主 Daemon 連線與執行階段憑證。',
  'daemon.cleanup.errorInProgress': '已有清理工作正在執行，請稍候完成後再試。',
  'daemon.cleanup.errorGeneric': (v) => `清理失敗：${v?.['error'] ?? ''}`,
  'daemon.cleanup.selectAtLeastOne': '請至少選擇一個分類。',
  'daemon.cleanup.scopeNote':
    '自動清理僅涵蓋暫存 agent-worktrees，不清理會話 .qwen/worktrees。',
  'daemon.cleanup.worktreesShortcut': '清理工作樹',
};

export const DAEMON_CLEANUP_MESSAGES_RU: Record<string, MessageEntry> = {
  'daemon.cleanup.title': 'Автоочистка',
  'daemon.cleanup.enabled': 'Автоочистка',
  'daemon.cleanup.enabledOn': 'Включено',
  'daemon.cleanup.enabledOff': 'Отключено',
  'daemon.cleanup.state': 'Состояние',
  'daemon.cleanup.stateRunning': 'Выполняется',
  'daemon.cleanup.stateIdle': 'Ожидание',
  'daemon.cleanup.interval': 'Интервал',
  'daemon.cleanup.lastRun': 'Последний запуск',
  'daemon.cleanup.neverRun': 'Никогда',
  'daemon.cleanup.reason.scheduled': 'По расписанию',
  'daemon.cleanup.reason.pressure': 'Нехватка места',
  'daemon.cleanup.reason.manual': 'Вручную',
  'daemon.cleanup.lastRunValue': (v) =>
    `${v?.['reason'] ?? ''} · ${v?.['finishedAt'] ?? ''}`,
  'daemon.cleanup.removed': 'Удалено',
  'daemon.cleanup.reclaimed': 'Освобождено',
  'daemon.cleanup.errors': 'Ошибки',
  'daemon.cleanup.categories': 'Категории очистки',
  'daemon.cleanup.category.tool-results': 'Результаты инструментов',
  'daemon.cleanup.category.updates': 'Старые версии обновлений',
  'daemon.cleanup.category.agent-worktrees':
    'Устаревшие рабочие деревья агентов',
  'daemon.cleanup.dryRun': 'Предпросмотр освобождаемого места (пробный запуск)',
  'daemon.cleanup.dryRunning': 'Подготовка предпросмотра…',
  'daemon.cleanup.run': 'Запустить очистку',
  'daemon.cleanup.runBusy': 'Очистка…',
  'daemon.cleanup.confirmTitle': 'Подтвердите очистку',
  'daemon.cleanup.confirmBody':
    'Будут безвозвратно удалены выбранные кеши и устаревшие рабочие деревья. Проверьте предпросмотр пробного запуска.',
  'daemon.cleanup.confirmDryRun': (v) =>
    `Последний пробный запуск оценил ${v?.['bytes'] ?? ''} к освобождению (${v?.['removed'] ?? 0} элем.).`,
  'daemon.cleanup.confirmButton': 'Подтвердить очистку',
  'daemon.cleanup.cancel': 'Отмена',
  'daemon.cleanup.previewTitle': 'Предпросмотр пробного запуска',
  'daemon.cleanup.resultTitle': 'Результат очистки',
  'daemon.cleanup.summary': (v) =>
    `Удалено: ${v?.['removed'] ?? 0} · освобождено ${v?.['bytes'] ?? ''} · ошибок: ${v?.['errors'] ?? 0}`,
  'daemon.cleanup.skipped': (v) => `Пропущено: ${v?.['reason'] ?? ''}`,
  'daemon.cleanup.errorPermission':
    'Очистка требует основного подключения к демону и его runtime-учетных данных.',
  'daemon.cleanup.errorInProgress':
    'Очистка уже выполняется. Дождитесь завершения и повторите попытку.',
  'daemon.cleanup.errorGeneric': (v) => `Ошибка очистки: ${v?.['error'] ?? ''}`,
  'daemon.cleanup.selectAtLeastOne': 'Выберите хотя бы одну категорию.',
  'daemon.cleanup.scopeNote':
    'Автоочистка охватывает только временные agent-worktrees, а не сессионные .qwen/worktrees.',
  'daemon.cleanup.worktreesShortcut': 'Очистить рабочие деревья',
};

export const DAEMON_CLEANUP_MESSAGES_AR: Record<string, MessageEntry> = {
  'daemon.cleanup.title': 'التنظيف التلقائي',
  'daemon.cleanup.enabled': 'التنظيف التلقائي',
  'daemon.cleanup.enabledOn': 'مفعّل',
  'daemon.cleanup.enabledOff': 'معطّل',
  'daemon.cleanup.state': 'الحالة',
  'daemon.cleanup.stateRunning': 'قيد التشغيل',
  'daemon.cleanup.stateIdle': 'خامل',
  'daemon.cleanup.interval': 'الفاصل الزمني',
  'daemon.cleanup.lastRun': 'آخر تشغيل',
  'daemon.cleanup.neverRun': 'أبداً',
  'daemon.cleanup.reason.scheduled': 'مجدول',
  'daemon.cleanup.reason.pressure': 'ضغط القرص',
  'daemon.cleanup.reason.manual': 'يدوي',
  'daemon.cleanup.lastRunValue': (v) =>
    `${v?.['reason'] ?? ''} · ${v?.['finishedAt'] ?? ''}`,
  'daemon.cleanup.removed': 'تمت الإزالة',
  'daemon.cleanup.reclaimed': 'تم تحرير',
  'daemon.cleanup.errors': 'الأخطاء',
  'daemon.cleanup.categories': 'فئات التنظيف',
  'daemon.cleanup.category.tool-results': 'نتائج الأدوات',
  'daemon.cleanup.category.updates': 'إصدارات التحديث القديمة',
  'daemon.cleanup.category.agent-worktrees': 'أشجار عمل الوكلاء القديمة',
  'daemon.cleanup.dryRun': 'معاينة المساحة القابلة للاسترجاع (تشغيل تجريبي)',
  'daemon.cleanup.dryRunning': 'جارٍ المعاينة…',
  'daemon.cleanup.run': 'تشغيل التنظيف',
  'daemon.cleanup.runBusy': 'جارٍ التنظيف…',
  'daemon.cleanup.confirmTitle': 'تأكيد التنظيف',
  'daemon.cleanup.confirmBody':
    'سيؤدي هذا إلى حذف ذاكرات التخزين المؤقت المحددة وأشجار العمل القديمة نهائياً. راجع معاينة التشغيل التجريبي قبل المتابعة.',
  'daemon.cleanup.confirmDryRun': (v) =>
    `قدّر التشغيل التجريبي الأخير ${v?.['bytes'] ?? ''} قابلة للاسترجاع عبر ${v?.['removed'] ?? 0} عنصر.`,
  'daemon.cleanup.confirmButton': 'تأكيد التنظيف',
  'daemon.cleanup.cancel': 'إلغاء',
  'daemon.cleanup.previewTitle': 'معاينة التشغيل التجريبي',
  'daemon.cleanup.resultTitle': 'نتيجة التنظيف',
  'daemon.cleanup.summary': (v) =>
    `تمت إزالة ${v?.['removed'] ?? 0} · تم تحرير ${v?.['bytes'] ?? ''} · ${v?.['errors'] ?? 0} أخطاء`,
  'daemon.cleanup.skipped': (v) => `تم التخطي: ${v?.['reason'] ?? ''}`,
  'daemon.cleanup.errorPermission':
    'يتطلب التنظيف اتصال Daemon الرئيسي وبيانات اعتماد وقت التشغيل.',
  'daemon.cleanup.errorInProgress':
    'هناك عملية تنظيف قيد التشغيل بالفعل. انتظر اكتمالها ثم أعد المحاولة.',
  'daemon.cleanup.errorGeneric': (v) => `فشل التنظيف: ${v?.['error'] ?? ''}`,
  'daemon.cleanup.selectAtLeastOne': 'اختر فئة واحدة على الأقل.',
  'daemon.cleanup.scopeNote':
    'يشمل التنظيف التلقائي مجلدات agent-worktrees المؤقتة فقط، لا .qwen/worktrees الخاصة بالجلسات.',
  'daemon.cleanup.worktreesShortcut': 'تنظيف أشجار العمل',
};
