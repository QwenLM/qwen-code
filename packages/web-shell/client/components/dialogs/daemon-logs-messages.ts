/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

type MessageEntry =
  | string
  | ((vars?: Record<string, string | number>) => string);

/**
 * Interactive-only strings for the Diagnostics online daemon log viewer.
 * Replaced with `daemon-logs-messages.transcript-stub.ts` during
 * `--mode transcript` builds so `/export html` stays lean.
 */
export const DAEMON_LOGS_MESSAGES_EN: Record<string, MessageEntry> = {
  'daemon.logsViewer.title': 'Recent daemon logs',
  'daemon.logsViewer.expand': 'View recent logs',
  'daemon.logsViewer.collapse': 'Hide logs',
  'daemon.logsViewer.levelGroupLabel': 'Filter logs by level',
  'daemon.logsViewer.viewportLabel': 'Scrollable daemon log entries',
  'daemon.logsViewer.levelAll': 'All',
  'daemon.logsViewer.searchPlaceholder': 'Filter log text…',
  'daemon.logsViewer.searchAriaLabel': 'Filter daemon logs',
  'daemon.logsViewer.clearSearch': 'Clear filter',
  'daemon.logsViewer.refresh': 'Refresh',
  'daemon.logsViewer.refreshing': 'Loading…',
  'daemon.logsViewer.copy': 'Copy logs',
  'daemon.logsViewer.copied': 'Copied',
  'daemon.logsViewer.retry': 'Retry',
  'daemon.logsViewer.loading': 'Loading recent logs…',
  'daemon.logsViewer.metaCount': (v) =>
    `Showing ${v?.['returned'] ?? 0} of ${v?.['matched'] ?? 0} matched · ${v?.['size'] ?? ''}`,
  'daemon.logsViewer.truncatedBadge': 'Tail window truncated',
  'daemon.logsViewer.redactedNote': 'Credentials redacted',
  'daemon.logsViewer.empty': 'No log entries recorded yet.',
  'daemon.logsViewer.emptyFiltered': 'No log entries match the current filter.',
  'daemon.logsViewer.stderrOnly':
    'File logging is disabled (stderr-only mode). Check the daemon process stderr output directly.',
  'daemon.logsViewer.unavailable': 'The active daemon log file is unavailable.',
  'daemon.logsViewer.unsupported':
    'The connected daemon version does not support online log viewing. Upgrade the daemon or inspect the local log file.',
  'daemon.logsViewer.permissionDenied':
    'Viewing daemon logs requires the primary daemon connection and its runtime credential.',
  'daemon.logsViewer.pathRejected':
    'The daemon log path failed safety verification (symlink or non-regular file).',
  'daemon.logsViewer.errorGeneric': (v) =>
    `Failed to load daemon logs: ${v?.['error'] ?? ''}`,
};

export const DAEMON_LOGS_MESSAGES_ZH: Record<string, MessageEntry> = {
  'daemon.logsViewer.title': '最近 Daemon 日志',
  'daemon.logsViewer.expand': '查看最近日志',
  'daemon.logsViewer.collapse': '收起日志',
  'daemon.logsViewer.levelGroupLabel': '按级别筛选日志',
  'daemon.logsViewer.viewportLabel': '可滚动的 Daemon 日志条目',
  'daemon.logsViewer.levelAll': '全部',
  'daemon.logsViewer.searchPlaceholder': '筛选日志关键词…',
  'daemon.logsViewer.searchAriaLabel': '筛选 Daemon 日志',
  'daemon.logsViewer.clearSearch': '清空筛选',
  'daemon.logsViewer.refresh': '刷新',
  'daemon.logsViewer.refreshing': '加载中…',
  'daemon.logsViewer.copy': '复制当前日志',
  'daemon.logsViewer.copied': '已复制',
  'daemon.logsViewer.retry': '重试',
  'daemon.logsViewer.loading': '正在加载最近日志…',
  'daemon.logsViewer.metaCount': (v) =>
    `显示 ${v?.['returned'] ?? 0} / 匹配 ${v?.['matched'] ?? 0} 条 · ${v?.['size'] ?? ''}`,
  'daemon.logsViewer.truncatedBadge': '仅显示尾部窗口',
  'daemon.logsViewer.redactedNote': '凭据已脱敏',
  'daemon.logsViewer.empty': '当前日志文件暂无记录。',
  'daemon.logsViewer.emptyFiltered': '当前筛选条件下无匹配日志。',
  'daemon.logsViewer.stderrOnly':
    '当前处于仅 stderr 日志模式，未写入日志文件，请直接查看 Daemon 进程的标准错误输出。',
  'daemon.logsViewer.unavailable': '当前活跃 Daemon 日志文件暂不可用。',
  'daemon.logsViewer.unsupported':
    '当前连接的 Daemon 版本暂不支持在线日志查看，请升级 Daemon 或直接查看本地日志文件。',
  'daemon.logsViewer.permissionDenied':
    '在线查看 Daemon 日志需要主 Daemon 连接与运行时凭据。',
  'daemon.logsViewer.pathRejected':
    'Daemon 日志路径未通过安全校验（符号链接或非普通文件）。',
  'daemon.logsViewer.errorGeneric': (v) =>
    `加载 Daemon 日志失败：${v?.['error'] ?? ''}`,
};

export const DAEMON_LOGS_MESSAGES_ZH_TW: Record<string, MessageEntry> = {
  'daemon.logsViewer.title': '最近 Daemon 日誌',
  'daemon.logsViewer.expand': '檢視最近日誌',
  'daemon.logsViewer.collapse': '收合日誌',
  'daemon.logsViewer.levelGroupLabel': '依層級篩選日誌',
  'daemon.logsViewer.viewportLabel': '可捲動的 Daemon 日誌項目',
  'daemon.logsViewer.levelAll': '全部',
  'daemon.logsViewer.searchPlaceholder': '篩選日誌關鍵字…',
  'daemon.logsViewer.searchAriaLabel': '篩選 Daemon 日誌',
  'daemon.logsViewer.clearSearch': '清除篩選',
  'daemon.logsViewer.refresh': '重新整理',
  'daemon.logsViewer.refreshing': '載入中…',
  'daemon.logsViewer.copy': '複製目前日誌',
  'daemon.logsViewer.copied': '已複製',
  'daemon.logsViewer.retry': '重試',
  'daemon.logsViewer.loading': '正在載入最近日誌…',
  'daemon.logsViewer.metaCount': (v) =>
    `顯示 ${v?.['returned'] ?? 0} / 符合 ${v?.['matched'] ?? 0} 筆 · ${v?.['size'] ?? ''}`,
  'daemon.logsViewer.truncatedBadge': '僅顯示尾端視窗',
  'daemon.logsViewer.redactedNote': '憑證已遮蔽',
  'daemon.logsViewer.empty': '目前日誌檔案尚無紀錄。',
  'daemon.logsViewer.emptyFiltered': '目前篩選條件下無符合的日誌。',
  'daemon.logsViewer.stderrOnly':
    '目前已停用檔案日誌（stderr-only 模式），請直接檢視 Daemon 行程的標準錯誤輸出。',
  'daemon.logsViewer.unavailable': '目前使用中的 Daemon 日誌檔案暫時無法取得。',
  'daemon.logsViewer.unsupported':
    '目前連線的 Daemon 版本尚未支援線上檢視日誌，請升級 Daemon 或直接檢視本機日誌檔案。',
  'daemon.logsViewer.permissionDenied':
    '線上檢視 Daemon 日誌需要主 Daemon 連線與執行階段憑證。',
  'daemon.logsViewer.pathRejected':
    'Daemon 日誌路徑未通過安全驗證（符號連結或非常規檔案）。',
  'daemon.logsViewer.errorGeneric': (v) =>
    `載入 Daemon 日誌失敗：${v?.['error'] ?? ''}`,
};

export const DAEMON_LOGS_MESSAGES_RU: Record<string, MessageEntry> = {
  'daemon.logsViewer.title': 'Недавние журналы демона',
  'daemon.logsViewer.expand': 'Показать недавние журналы',
  'daemon.logsViewer.collapse': 'Скрыть журналы',
  'daemon.logsViewer.levelGroupLabel': 'Фильтр журналов по уровню',
  'daemon.logsViewer.viewportLabel': 'Прокручиваемые записи журнала демона',
  'daemon.logsViewer.levelAll': 'Все',
  'daemon.logsViewer.searchPlaceholder': 'Фильтр по тексту журнала…',
  'daemon.logsViewer.searchAriaLabel': 'Фильтр журналов демона',
  'daemon.logsViewer.clearSearch': 'Очистить фильтр',
  'daemon.logsViewer.refresh': 'Обновить',
  'daemon.logsViewer.refreshing': 'Загрузка…',
  'daemon.logsViewer.copy': 'Копировать журналы',
  'daemon.logsViewer.copied': 'Скопировано',
  'daemon.logsViewer.retry': 'Повторить',
  'daemon.logsViewer.loading': 'Загрузка недавних журналов…',
  'daemon.logsViewer.metaCount': (v) =>
    `Показано ${v?.['returned'] ?? 0} из ${v?.['matched'] ?? 0} совпадений · ${v?.['size'] ?? ''}`,
  'daemon.logsViewer.truncatedBadge': 'Показан только конец файла',
  'daemon.logsViewer.redactedNote': 'Учетные данные скрыты',
  'daemon.logsViewer.empty': 'Записей в журнале пока нет.',
  'daemon.logsViewer.emptyFiltered':
    'Нет записей журнала, соответствующих фильтру.',
  'daemon.logsViewer.stderrOnly':
    'Запись в файл отключена (режим stderr-only). Проверьте поток stderr процесса демона напрямую.',
  'daemon.logsViewer.unavailable': 'Активный файл журнала демона недоступен.',
  'daemon.logsViewer.unsupported':
    'Подключенная версия демона не поддерживает онлайн-просмотр журналов. Обновите демон или откройте локальный файл журнала.',
  'daemon.logsViewer.permissionDenied':
    'Просмотр журналов демона требует основного подключения к демону и его runtime-учетных данных.',
  'daemon.logsViewer.pathRejected':
    'Путь к файлу журнала демона не прошел проверку безопасности (символическая ссылка или не обычный файл).',
  'daemon.logsViewer.errorGeneric': (v) =>
    `Не удалось загрузить журналы демона: ${v?.['error'] ?? ''}`,
};

export const DAEMON_LOGS_MESSAGES_AR: Record<string, MessageEntry> = {
  'daemon.logsViewer.title': 'سجلات Daemon الأخيرة',
  'daemon.logsViewer.expand': 'عرض السجلات الأخيرة',
  'daemon.logsViewer.collapse': 'إخفاء السجلات',
  'daemon.logsViewer.levelGroupLabel': 'تصفية السجلات حسب المستوى',
  'daemon.logsViewer.viewportLabel': 'سجلات Daemon القابلة للتمرير',
  'daemon.logsViewer.levelAll': 'الكل',
  'daemon.logsViewer.searchPlaceholder': 'تصفية نص السجل…',
  'daemon.logsViewer.searchAriaLabel': 'تصفية سجلات Daemon',
  'daemon.logsViewer.clearSearch': 'مسح التصفية',
  'daemon.logsViewer.refresh': 'تحديث',
  'daemon.logsViewer.refreshing': 'جارٍ التحميل…',
  'daemon.logsViewer.copy': 'نسخ السجلات',
  'daemon.logsViewer.copied': 'تم النسخ',
  'daemon.logsViewer.retry': 'إعادة المحاولة',
  'daemon.logsViewer.loading': 'جارٍ تحميل السجلات الأخيرة…',
  'daemon.logsViewer.metaCount': (v) =>
    `عرض ${v?.['returned'] ?? 0} من أصل ${v?.['matched'] ?? 0} مطابق · ${v?.['size'] ?? ''}`,
  'daemon.logsViewer.truncatedBadge': 'تم اقتطاع نافذة الذيل',
  'daemon.logsViewer.redactedNote': 'تم إخفاء بيانات الاعتماد',
  'daemon.logsViewer.empty': 'لا توجد إدخالات سجل مسجلة بعد.',
  'daemon.logsViewer.emptyFiltered':
    'لا توجد إدخالات سجل تطابق التصفية الحالية.',
  'daemon.logsViewer.stderrOnly':
    'تم تعطيل التسجيل في الملف (وضع stderr-only). راجع مخرجات stderr لعملية Daemon مباشرة.',
  'daemon.logsViewer.unavailable': 'ملف سجل Daemon النشط غير متاح حالياً.',
  'daemon.logsViewer.unsupported':
    'إصدار Daemon المتصل لا يدعم عرض السجلات عبر الواجهة. قم بترقية Daemon أو افحص ملف السجل المحلي.',
  'daemon.logsViewer.permissionDenied':
    'يتطلب عرض سجلات Daemon اتصال Daemon الرئيسي وبيانات اعتماد وقت التشغيل.',
  'daemon.logsViewer.pathRejected':
    'فشل التحقق الأمني لمسار سجل Daemon (رابط رمزي أو ملف غير عادي).',
  'daemon.logsViewer.errorGeneric': (v) =>
    `تعذر تحميل سجلات Daemon: ${v?.['error'] ?? ''}`,
};

export const DAEMON_LOGS_MESSAGES_JA: Record<string, MessageEntry> = {
  'daemon.logsViewer.title': '最近のデーモンログ',
  'daemon.logsViewer.expand': '最近のログを表示',
  'daemon.logsViewer.collapse': 'ログを隠す',
  'daemon.logsViewer.levelGroupLabel': 'レベルでログを絞り込む',
  'daemon.logsViewer.viewportLabel': 'スクロール可能なデーモンログ',
  'daemon.logsViewer.levelAll': 'すべて',
  'daemon.logsViewer.searchPlaceholder': 'ログテキストを絞り込み…',
  'daemon.logsViewer.searchAriaLabel': 'デーモンログを絞り込む',
  'daemon.logsViewer.clearSearch': '絞り込みを解除',
  'daemon.logsViewer.refresh': '更新',
  'daemon.logsViewer.refreshing': '読み込み中…',
  'daemon.logsViewer.copy': 'ログをコピー',
  'daemon.logsViewer.copied': 'コピーしました',
  'daemon.logsViewer.retry': '再試行',
  'daemon.logsViewer.loading': '最近のログを読み込み中…',
  'daemon.logsViewer.metaCount': (v) =>
    `${v?.['returned'] ?? 0} / ${v?.['matched'] ?? 0} 件を表示 · ${v?.['size'] ?? ''}`,
  'daemon.logsViewer.truncatedBadge': '末尾ウィンドウのみ表示',
  'daemon.logsViewer.redactedNote': '認証情報はマスク済み',
  'daemon.logsViewer.empty': 'まだログエントリは記録されていません。',
  'daemon.logsViewer.emptyFiltered':
    '現在のフィルターに一致するログはありません。',
  'daemon.logsViewer.stderrOnly':
    'ファイルログは無効です（stderr-only モード）。デーモンプロセスの標準エラー出力を直接確認してください。',
  'daemon.logsViewer.unavailable':
    '現在のデーモンログファイルは利用できません。',
  'daemon.logsViewer.unsupported':
    '接続中のデーモンバージョンはオンラインログ表示に対応していません。デーモンをアップグレードするか、ローカルログファイルを直接確認してください。',
  'daemon.logsViewer.permissionDenied':
    'デーモンログの表示にはプライマリデーモン接続とランタイム認証情報が必要です。',
  'daemon.logsViewer.pathRejected':
    'デーモンログのパスが安全検証に失敗しました（シンボリックリンクまたは非通常ファイル）。',
  'daemon.logsViewer.errorGeneric': (v) =>
    `デーモンログの読み込みに失敗しました: ${v?.['error'] ?? ''}`,
};
