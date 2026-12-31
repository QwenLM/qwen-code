/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useI18n, type WebShellLanguage } from '../../i18n';
import type { ManagedSessionImportPhase } from './managed-session-import-types';
import type { SessionImportErrorCode } from './managed-session-import-runner';

export interface ManagedSessionImportMessages {
  readonly entryButton: string;
  readonly dialogTitle: string;
  readonly dialogDescription: string;
  readonly fileLabel: string;
  readonly filePickButton: string;
  readonly fileChangeButton: string;
  readonly fileDropHint: string;
  readonly fileEmptyHint: string;
  readonly uploadModeSinglePut: string;
  readonly uploadModeMultipart: string;
  readonly workspaceLabel: string;
  readonly workspaceUnboundOption: string;
  readonly titleLabel: string;
  readonly titlePlaceholder: string;
  readonly modelLabel: string;
  readonly modelDefaultOption: string;
  readonly approvalModeLabel: string;
  readonly submitButton: string;
  readonly cancelButton: string;
  readonly cancelImportButton: string;
  readonly cancellingButton: string;
  readonly closeButton: string;
  readonly retryButton: string;
  readonly openSessionButton: string;
  readonly stageInitiating: string;
  readonly stageUploading: string;
  readonly stageStarting: string;
  readonly stageProcessing: string;
  readonly uploadPartsProgress: (completed: number, total: number) => string;
  readonly turnsProgress: (imported: number, total: number) => string;
  readonly phaseLabels: Record<ManagedSessionImportPhase, string>;
  readonly succeededTitle: string;
  readonly succeededDescription: string;
  readonly reportTurnsLabel: string;
  readonly reportContextLabel: string;
  readonly reportSkippedLabel: string;
  readonly reportTruncatedLabel: string;
  readonly reportClosedToolsLabel: string;
  readonly boundaryFullHistory: string;
  readonly boundaryCompaction: (
    hotTurns?: number,
    coldTurns?: number,
  ) => string;
  readonly boundaryTailWindow: (
    hotTurns?: number,
    coldTurns?: number,
  ) => string;
  readonly boundaryEmpty: string;
  readonly diagnosticsToggle: (count: number) => string;
  readonly diagnosticLine: (line: number) => string;
  readonly cancelledTitle: string;
  readonly cancelledDescription: string;
  readonly failedTitle: string;
  readonly errors: Record<SessionImportErrorCode, string>;
}

const EN: ManagedSessionImportMessages = {
  entryButton: 'Import JSONL session',
  dialogTitle: 'Import JSONL session',
  dialogDescription:
    'Upload a Qwen chat-record JSONL file (up to 1 GiB) to create a resumable cloud session.',
  fileLabel: 'Session JSONL file',
  filePickButton: 'Choose .jsonl file',
  fileChangeButton: 'Change file',
  fileDropHint:
    'Drop a .jsonl file here or choose from your device. Large files upload in chunks.',
  fileEmptyHint:
    'Up to 1 GiB. Files are streamed directly to object storage in chunks.',
  uploadModeSinglePut: 'Direct upload',
  uploadModeMultipart: 'Chunked upload',
  workspaceLabel: 'Target workspace',
  workspaceUnboundOption: 'No workspace (unbound session)',
  titleLabel: 'Session title (optional)',
  titlePlaceholder: 'Auto-detected from the JSONL file',
  modelLabel: 'Model (optional)',
  modelDefaultOption: 'Default model',
  approvalModeLabel: 'Approval mode',
  submitButton: 'Start import',
  cancelButton: 'Cancel',
  cancelImportButton: 'Cancel import',
  cancellingButton: 'Cancelling…',
  closeButton: 'Close',
  retryButton: 'Try again',
  openSessionButton: 'Open session',
  stageInitiating: 'Preparing upload…',
  stageUploading: 'Uploading session file…',
  stageStarting: 'Verifying upload and queueing import…',
  stageProcessing: 'Importing session…',
  uploadPartsProgress: (completed, total) => `${completed} / ${total} chunks`,
  turnsProgress: (imported, total) => `${imported} / ${total} turns`,
  phaseLabels: {
    awaiting_upload: 'Waiting for upload',
    queued: 'Queued for import worker',
    indexing: 'Indexing JSONL records',
    ingesting_public: 'Importing conversation history',
    ingesting_journal: 'Building active model context',
    finalizing: 'Finalizing session',
    completed: 'Import complete',
    failed: 'Import failed',
    cancelled: 'Import cancelled',
    expired: 'Upload window expired',
  },
  succeededTitle: 'Session imported',
  succeededDescription:
    'Conversation history and active context are ready. Open the session to continue.',
  reportTurnsLabel: 'Imported turns',
  reportContextLabel: 'Active context',
  reportSkippedLabel: 'Skipped records',
  reportTruncatedLabel: 'Truncated large items',
  reportClosedToolsLabel: 'Closed dangling tool calls',
  boundaryFullHistory: 'Full history kept in active context',
  boundaryCompaction: (hotTurns, coldTurns) =>
    hotTurns !== undefined && coldTurns !== undefined
      ? `Compaction split (${hotTurns} active / ${coldTurns} archived turns)`
      : 'Split at latest compaction boundary',
  boundaryTailWindow: (hotTurns, coldTurns) =>
    hotTurns !== undefined && coldTurns !== undefined
      ? `Tail window (${hotTurns} active / ${coldTurns} archived turns)`
      : 'Recent tail window kept in active context',
  boundaryEmpty: 'Empty history',
  diagnosticsToggle: (count) => `Import notes (${count})`,
  diagnosticLine: (line) => `Line ${line}`,
  cancelledTitle: 'Import cancelled',
  cancelledDescription:
    'The upload was stopped and staging data was cleaned up.',
  failedTitle: 'Import failed',
  errors: {
    empty_file: 'The selected file is empty. Choose a non-empty JSONL file.',
    file_too_large: 'The selected file exceeds the 1 GiB import limit.',
    import_file_too_large:
      'The file exceeds the maximum import size allowed by this server.',
    session_import_disabled: 'Cloud session import is disabled on this server.',
    session_import_unavailable:
      'Session import storage is temporarily unavailable. Try again later.',
    session_import_concurrency_limit:
      'Too many imports are already running for this tenant. Wait for one to finish and try again.',
    session_import_expired:
      'The upload window expired before completion. Start a new import.',
    workspace_not_found:
      'The selected workspace was not found or is no longer accessible.',
    workspace_forbidden:
      'You do not have permission to create sessions in this workspace.',
    workspace_unavailable: 'The selected workspace is currently unavailable.',
    workspace_execution_unavailable:
      'This external workspace does not allow cloud session import.',
    missing_etag:
      'Chunk upload succeeded, but the storage response did not expose the ETag header (check bucket CORS configuration).',
    upload_failed:
      'Could not upload the file to object storage. Check network connectivity and storage CORS.',
    unauthorized: 'Sign in again to import sessions.',
    invalid_request:
      'The import settings were rejected by the server. Review your selections and retry.',
    import_failed: 'The session could not be imported.',
  },
};

const ZH_CN: ManagedSessionImportMessages = {
  entryButton: '导入 JSONL 会话',
  dialogTitle: '导入 JSONL 会话',
  dialogDescription:
    '上传原生 Qwen 对话记录 JSONL 文件（最高 1 GiB），创建可续聊的云端会话。',
  fileLabel: '会话 JSONL 文件',
  filePickButton: '选择 .jsonl 文件',
  fileChangeButton: '重新选择',
  fileDropHint:
    '将 .jsonl 文件拖拽到此处，或从本地选择。大文件将自动分片直传。',
  fileEmptyHint: '最高支持 1 GiB，浏览器按片流式直传至对象存储。',
  uploadModeSinglePut: '单次直传',
  uploadModeMultipart: '分片上传',
  workspaceLabel: '目标工作区',
  workspaceUnboundOption: '不绑定工作区',
  titleLabel: '会话标题（可选）',
  titlePlaceholder: '默认从 JSONL 文件自动提取',
  modelLabel: '模型（可选）',
  modelDefaultOption: '使用默认模型',
  approvalModeLabel: '审批模式',
  submitButton: '开始导入',
  cancelButton: '取消',
  cancelImportButton: '取消导入',
  cancellingButton: '正在取消…',
  closeButton: '关闭',
  retryButton: '重试',
  openSessionButton: '打开会话',
  stageInitiating: '正在准备上传…',
  stageUploading: '正在上传会话文件…',
  stageStarting: '正在校验上传并排队导入…',
  stageProcessing: '正在导入会话…',
  uploadPartsProgress: (completed, total) => `${completed} / ${total} 分片`,
  turnsProgress: (imported, total) => `${imported} / ${total} 轮`,
  phaseLabels: {
    awaiting_upload: '等待上传',
    queued: '排队等待导入节点',
    indexing: '解析 JSONL 索引',
    ingesting_public: '导入对话历史',
    ingesting_journal: '构建活跃上下文',
    finalizing: '完成激活',
    completed: '导入完成',
    failed: '导入失败',
    cancelled: '已取消导入',
    expired: '上传窗口已过期',
  },
  succeededTitle: '会话导入完成',
  succeededDescription:
    '对话历史与活跃模型上下文已就绪，打开会话即可继续对话。',
  reportTurnsLabel: '导入轮次',
  reportContextLabel: '上下文切分',
  reportSkippedLabel: '跳过记录',
  reportTruncatedLabel: '截断大条目',
  reportClosedToolsLabel: '闭合悬空工具调用',
  boundaryFullHistory: '完整历史保留在活跃上下文中',
  boundaryCompaction: (hotTurns, coldTurns) =>
    hotTurns !== undefined && coldTurns !== undefined
      ? `按压缩点冷热切分（活跃 ${hotTurns} 轮 / 历史归档 ${coldTurns} 轮）`
      : '按最新压缩点冷热切分',
  boundaryTailWindow: (hotTurns, coldTurns) =>
    hotTurns !== undefined && coldTurns !== undefined
      ? `按尾部窗口切分（活跃 ${hotTurns} 轮 / 历史归档 ${coldTurns} 轮）`
      : '保留最近轮次在活跃上下文中',
  boundaryEmpty: '空对话历史',
  diagnosticsToggle: (count) => `导入诊断说明（${count}）`,
  diagnosticLine: (line) => `第 ${line} 行`,
  cancelledTitle: '已取消导入',
  cancelledDescription: '上传已中止，暂存对象已清理。',
  failedTitle: '导入失败',
  errors: {
    empty_file: '所选文件为空，请选择非空的 JSONL 文件。',
    file_too_large: '所选文件超过 1 GiB 导入大小上限。',
    import_file_too_large: '文件超过服务端允许的最大导入体积。',
    session_import_disabled: '当前服务端未开启云端会话导入功能。',
    session_import_unavailable: '会话导入存储暂时不可用，请稍后重试。',
    session_import_concurrency_limit:
      '当前租户同时进行的导入任务已达上限，请等待现有任务完成后重试。',
    session_import_expired: '上传窗口已过期，请重新发起导入。',
    workspace_not_found: '目标工作区不存在或已无访问权限。',
    workspace_forbidden: '您没有在该工作区创建会话的权限。',
    workspace_unavailable: '目标工作区当前不可用。',
    workspace_execution_unavailable: '该外部工作区不支持云端会话导入。',
    missing_etag:
      '分片已上传但存储响应未暴露 ETag 响应头，请检查对象存储 Bucket 的 CORS 配置。',
    upload_failed: '上传文件到对象存储失败，请检查网络连接或存储 CORS 配置。',
    unauthorized: '身份已失效，请重新登录后再导入。',
    invalid_request: '导入参数校验未通过，请检查配置后重试。',
    import_failed: '会话导入失败。',
  },
};

const ZH_TW: ManagedSessionImportMessages = {
  entryButton: '匯入 JSONL 工作階段',
  dialogTitle: '匯入 JSONL 工作階段',
  dialogDescription:
    '上傳原生 Qwen 對話記錄 JSONL 檔案（最高 1 GiB），建立可續聊的雲端工作階段。',
  fileLabel: '工作階段 JSONL 檔案',
  filePickButton: '選擇 .jsonl 檔案',
  fileChangeButton: '重新選擇',
  fileDropHint:
    '將 .jsonl 檔案拖曳至此，或從裝置選擇。大型檔案將自動分片直傳。',
  fileEmptyHint: '最高支援 1 GiB，瀏覽器將按分片串流直傳至物件儲存。',
  uploadModeSinglePut: '單次直傳',
  uploadModeMultipart: '分片上傳',
  workspaceLabel: '目標工作區',
  workspaceUnboundOption: '不綁定工作區',
  titleLabel: '工作階段標題（選填）',
  titlePlaceholder: '預設從 JSONL 檔案自動擷取',
  modelLabel: '模型（選填）',
  modelDefaultOption: '使用預設模型',
  approvalModeLabel: '核准模式',
  submitButton: '開始匯入',
  cancelButton: '取消',
  cancelImportButton: '取消匯入',
  cancellingButton: '正在取消…',
  closeButton: '關閉',
  retryButton: '重試',
  openSessionButton: '開啟工作階段',
  stageInitiating: '正在準備上傳…',
  stageUploading: '正在上傳工作階段檔案…',
  stageStarting: '正在驗證上傳並排入匯入佇列…',
  stageProcessing: '正在匯入工作階段…',
  uploadPartsProgress: (completed, total) => `${completed} / ${total} 分片`,
  turnsProgress: (imported, total) => `${imported} / ${total} 輪`,
  phaseLabels: {
    awaiting_upload: '等待上傳',
    queued: '排隊等待匯入節點',
    indexing: '解析 JSONL 索引',
    ingesting_public: '匯入對話歷史',
    ingesting_journal: '建構活躍上下文',
    finalizing: '完成啟用',
    completed: '匯入完成',
    failed: '匯入失敗',
    cancelled: '已取消匯入',
    expired: '上傳視窗已過期',
  },
  succeededTitle: '工作階段匯入完成',
  succeededDescription:
    '對話歷史與活躍模型上下文已就緒，開啟工作階段即可繼續對話。',
  reportTurnsLabel: '匯入輪次',
  reportContextLabel: '上下文切分',
  reportSkippedLabel: '略過記錄',
  reportTruncatedLabel: '截斷大型項目',
  reportClosedToolsLabel: '閉合懸空工具呼叫',
  boundaryFullHistory: '完整歷史保留在活躍上下文中',
  boundaryCompaction: (hotTurns, coldTurns) =>
    hotTurns !== undefined && coldTurns !== undefined
      ? `依壓縮點切分（活躍 ${hotTurns} 輪 / 歷史封存 ${coldTurns} 輪）`
      : '依最新壓縮點切分',
  boundaryTailWindow: (hotTurns, coldTurns) =>
    hotTurns !== undefined && coldTurns !== undefined
      ? `依尾端視窗切分（活躍 ${hotTurns} 輪 / 歷史封存 ${coldTurns} 輪）`
      : '保留最近輪次於活躍上下文中',
  boundaryEmpty: '空對話歷史',
  diagnosticsToggle: (count) => `匯入診斷說明（${count}）`,
  diagnosticLine: (line) => `第 ${line} 行`,
  cancelledTitle: '已取消匯入',
  cancelledDescription: '上傳已中止，暫存物件已清理。',
  failedTitle: '匯入失敗',
  errors: {
    empty_file: '所選檔案為空，請選擇非空的 JSONL 檔案。',
    file_too_large: '所選檔案超過 1 GiB 匯入大小上限。',
    import_file_too_large: '檔案超過伺服器允許的最大匯入大小。',
    session_import_disabled: '此伺服器未啟用雲端工作階段匯入功能。',
    session_import_unavailable: '工作階段匯入儲存暫時無法使用，請稍後重試。',
    session_import_concurrency_limit:
      '目前租戶同時進行的匯入任務已達上限，請等待現有任務完成後再試。',
    session_import_expired: '上傳視窗已過期，請重新發起匯入。',
    workspace_not_found: '找不到目標工作區或已無存取權限。',
    workspace_forbidden: '您沒有在此工作區建立工作階段的權限。',
    workspace_unavailable: '目標工作區目前無法使用。',
    workspace_execution_unavailable: '此外部工作區不支援雲端工作階段匯入。',
    missing_etag:
      '分片已上傳但儲存回應未公開 ETag 標頭，請檢查物件儲存 Bucket 的 CORS 設定。',
    upload_failed: '上傳檔案至物件儲存失敗，請檢查網路連線或儲存 CORS 設定。',
    unauthorized: '登入已失效，請重新登入後再匯入。',
    invalid_request: '匯入設定驗證失敗，請檢查後重試。',
    import_failed: '無法匯入此工作階段。',
  },
};

const RU: ManagedSessionImportMessages = {
  entryButton: 'Импорт JSONL-сессии',
  dialogTitle: 'Импорт JSONL-сессии',
  dialogDescription:
    'Загрузите файл Qwen JSONL (до 1 ГиБ), чтобы создать облачную сессию с возможностью продолжения.',
  fileLabel: 'Файл сессии JSONL',
  filePickButton: 'Выбрать файл .jsonl',
  fileChangeButton: 'Выбрать другой',
  fileDropHint:
    'Перетащите файл .jsonl сюда или выберите на устройстве. Большие файлы загружаются частями.',
  fileEmptyHint:
    'До 1 ГиБ. Файлы передаются напрямую в объектное хранилище частями.',
  uploadModeSinglePut: 'Прямая загрузка',
  uploadModeMultipart: 'Загрузка частями',
  workspaceLabel: 'Целевая рабочая область',
  workspaceUnboundOption: 'Без рабочей области',
  titleLabel: 'Название сессии (необязательно)',
  titlePlaceholder: 'Определяется автоматически из JSONL',
  modelLabel: 'Модель (необязательно)',
  modelDefaultOption: 'Модель по умолчанию',
  approvalModeLabel: 'Режим подтверждения',
  submitButton: 'Начать импорт',
  cancelButton: 'Отмена',
  cancelImportButton: 'Отменить импорт',
  cancellingButton: 'Отмена…',
  closeButton: 'Закрыть',
  retryButton: 'Повторить',
  openSessionButton: 'Открыть сессию',
  stageInitiating: 'Подготовка загрузки…',
  stageUploading: 'Загрузка файла сессии…',
  stageStarting: 'Проверка загрузки и постановка в очередь…',
  stageProcessing: 'Импорт сессии…',
  uploadPartsProgress: (completed, total) => `${completed} / ${total} частей`,
  turnsProgress: (imported, total) => `${imported} / ${total} ходов`,
  phaseLabels: {
    awaiting_upload: 'Ожидание загрузки',
    queued: 'В очереди обработчика',
    indexing: 'Индексация записей JSONL',
    ingesting_public: 'Импорт истории диалога',
    ingesting_journal: 'Построение активного контекста',
    finalizing: 'Завершение активации',
    completed: 'Импорт завершён',
    failed: 'Ошибка импорта',
    cancelled: 'Импорт отменён',
    expired: 'Время загрузки истекло',
  },
  succeededTitle: 'Сессия импортирована',
  succeededDescription:
    'История диалога и активный контекст готовы. Откройте сессию, чтобы продолжить.',
  reportTurnsLabel: 'Импортировано ходов',
  reportContextLabel: 'Активный контекст',
  reportSkippedLabel: 'Пропущено записей',
  reportTruncatedLabel: 'Сокращено крупных элементов',
  reportClosedToolsLabel: 'Закрыто незавершённых вызовов',
  boundaryFullHistory: 'Полная история сохранена в активном контексте',
  boundaryCompaction: (hotTurns, coldTurns) =>
    hotTurns !== undefined && coldTurns !== undefined
      ? `Разделение по сжатию (${hotTurns} активных / ${coldTurns} в архиве)`
      : 'Разделение по последней точке сжатия',
  boundaryTailWindow: (hotTurns, coldTurns) =>
    hotTurns !== undefined && coldTurns !== undefined
      ? `Хвостовое окно (${hotTurns} активных / ${coldTurns} в архиве)`
      : 'Последние ходы сохранены в активном контексте',
  boundaryEmpty: 'Пустая история',
  diagnosticsToggle: (count) => `Заметки импорта (${count})`,
  diagnosticLine: (line) => `Строка ${line}`,
  cancelledTitle: 'Импорт отменён',
  cancelledDescription: 'Загрузка остановлена, временные данные очищены.',
  failedTitle: 'Ошибка импорта',
  errors: {
    empty_file: 'Выбранный файл пуст. Выберите непустой файл JSONL.',
    file_too_large: 'Размер файла превышает лимит 1 ГиБ.',
    import_file_too_large:
      'Файл превышает максимальный размер, разрешённый сервером.',
    session_import_disabled: 'Облачный импорт сессий отключён на этом сервере.',
    session_import_unavailable:
      'Хранилище импорта временно недоступно. Повторите позже.',
    session_import_concurrency_limit:
      'Превышен лимит одновременных импортов для арендатора. Дождитесь завершения текущих задач.',
    session_import_expired: 'Окно загрузки истекло. Начните импорт заново.',
    workspace_not_found: 'Выбранная рабочая область не найдена или недоступна.',
    workspace_forbidden:
      'Недостаточно прав для создания сессий в этой рабочей области.',
    workspace_unavailable: 'Выбранная рабочая область временно недоступна.',
    workspace_execution_unavailable:
      'Эта внешняя рабочая область не поддерживает облачный импорт.',
    missing_etag:
      'Часть загружена, но ответ хранилища не раскрыл заголовок ETag (проверьте CORS бакета).',
    upload_failed:
      'Не удалось загрузить файл в объектное хранилище. Проверьте сеть и CORS.',
    unauthorized: 'Войдите снова, чтобы импортировать сессии.',
    invalid_request:
      'Сервер отклонил параметры импорта. Проверьте настройки и повторите.',
    import_failed: 'Не удалось импортировать сессию.',
  },
};

const AR: ManagedSessionImportMessages = {
  entryButton: 'استيراد جلسة JSONL',
  dialogTitle: 'استيراد جلسة JSONL',
  dialogDescription:
    'ارفع ملف سجلات محادثة Qwen بصيغة JSONL (حتى 1 غيغابايت) لإنشاء جلسة سحابية قابلة للاستئناف.',
  fileLabel: 'ملف جلسة JSONL',
  filePickButton: 'اختيار ملف ‎.jsonl',
  fileChangeButton: 'تغيير الملف',
  fileDropHint:
    'اسحب ملف ‎.jsonl هنا أو اختره من جهازك. تُرفع الملفات الكبيرة على أجزاء.',
  fileEmptyHint:
    'حتى 1 غيغابايت. يتم بث الملفات مباشرةً إلى تخزين الكائنات على أجزاء.',
  uploadModeSinglePut: 'رفع مباشر',
  uploadModeMultipart: 'رفع مجزأ',
  workspaceLabel: 'مساحة العمل المستهدفة',
  workspaceUnboundOption: 'بدون مساحة عمل (جلسة غير مرتبطة)',
  titleLabel: 'عنوان الجلسة (اختياري)',
  titlePlaceholder: 'يُستخرج تلقائياً من ملف JSONL',
  modelLabel: 'النموذج (اختياري)',
  modelDefaultOption: 'النموذج الافتراضي',
  approvalModeLabel: 'وضع الموافقة',
  submitButton: 'بدء الاستيراد',
  cancelButton: 'إلغاء',
  cancelImportButton: 'إلغاء الاستيراد',
  cancellingButton: 'جارٍ الإلغاء…',
  closeButton: 'إغلاق',
  retryButton: 'إعادة المحاولة',
  openSessionButton: 'فتح الجلسة',
  stageInitiating: 'جارٍ تجهيز الرفع…',
  stageUploading: 'جارٍ رفع ملف الجلسة…',
  stageStarting: 'جارٍ التحقق من الرفع وجدولة الاستيراد…',
  stageProcessing: 'جارٍ استيراد الجلسة…',
  uploadPartsProgress: (completed, total) => `${completed} / ${total} أجزاء`,
  turnsProgress: (imported, total) => `${imported} / ${total} أدوار`,
  phaseLabels: {
    awaiting_upload: 'بانتظار الرفع',
    queued: 'في قائمة انتظار عامل الاستيراد',
    indexing: 'فهرسة سجلات JSONL',
    ingesting_public: 'استيراد سجل المحادثة',
    ingesting_journal: 'بناء السياق النشط للنموذج',
    finalizing: 'إنهاء وتفعيل الجلسة',
    completed: 'اكتمل الاستيراد',
    failed: 'فشل الاستيراد',
    cancelled: 'تم إلغاء الاستيراد',
    expired: 'انتهت مهلة الرفع',
  },
  succeededTitle: 'تم استيراد الجلسة',
  succeededDescription:
    'سجل المحادثة والسياق النشط جاهزان. افتح الجلسة للمتابعة.',
  reportTurnsLabel: 'الأدوار المستوردة',
  reportContextLabel: 'السياق النشط',
  reportSkippedLabel: 'السجلات المتخطاة',
  reportTruncatedLabel: 'العناصر الكبيرة المقتطعة',
  reportClosedToolsLabel: 'استدعاءات الأدوات المعلقة المغلقة',
  boundaryFullHistory: 'تم الاحتفاظ بالسجل الكامل في السياق النشط',
  boundaryCompaction: (hotTurns, coldTurns) =>
    hotTurns !== undefined && coldTurns !== undefined
      ? `تقسيم عند نقطة الضغط (${hotTurns} نشط / ${coldTurns} مؤرشف)`
      : 'تم التقسيم عند آخر نقطة ضغط',
  boundaryTailWindow: (hotTurns, coldTurns) =>
    hotTurns !== undefined && coldTurns !== undefined
      ? `نافذة الأحدث (${hotTurns} نشط / ${coldTurns} مؤرشف)`
      : 'تم الاحتفاظ بأحدث الأدوار في السياق النشط',
  boundaryEmpty: 'سجل فارغ',
  diagnosticsToggle: (count) => `ملاحظات الاستيراد (${count})`,
  diagnosticLine: (line) => `السطر ${line}`,
  cancelledTitle: 'تم إلغاء الاستيراد',
  cancelledDescription: 'تم إيقاف الرفع وتنظيف البيانات المؤقتة.',
  failedTitle: 'فشل الاستيراد',
  errors: {
    empty_file: 'الملف المحدد فارغ. اختر ملف JSONL غير فارغ.',
    file_too_large:
      'يتجاوز الملف المحدد الحد الأقصى للاستيراد البالغ 1 غيغابايت.',
    import_file_too_large:
      'يتجاوز الملف الحد الأقصى المسموح به على هذا الخادم.',
    session_import_disabled:
      'ميزة استيراد الجلسات السحابية معطلة على هذا الخادم.',
    session_import_unavailable: 'تخزين الاستيراد غير متاح مؤقتاً. حاول لاحقاً.',
    session_import_concurrency_limit:
      'وصلت عمليات الاستيراد المتزامنة لهذا المستأجر إلى الحد الأقصى. انتظر انتهاء إحداها وحاول مجدداً.',
    session_import_expired:
      'انتهت مهلة الرفع قبل الاكتمال. ابدأ عملية استيراد جديدة.',
    workspace_not_found: 'تعذر العثور على مساحة العمل المحددة أو لم تعد متاحة.',
    workspace_forbidden: 'ليس لديك صلاحية لإنشاء جلسات في مساحة العمل هذه.',
    workspace_unavailable: 'مساحة العمل المحددة غير متاحة حالياً.',
    workspace_execution_unavailable:
      'لا تدعم مساحة العمل الخارجية هذه الاستيراد السحابي للجلسات.',
    missing_etag:
      'نجح رفع الجزء لكن استجابة التخزين لم تكشف ترويسة ETag (تحقق من إعدادات CORS للحاوية).',
    upload_failed:
      'تعذر رفع الملف إلى تخزين الكائنات. تحقق من الاتصال وإعدادات CORS.',
    unauthorized: 'سجّل الدخول مجدداً لاستيراد الجلسات.',
    invalid_request:
      'رفض الخادم إعدادات الاستيراد. راجع اختياراتك وأعد المحاولة.',
    import_failed: 'تعذر استيراد الجلسة.',
  },
};

const JA: ManagedSessionImportMessages = {
  entryButton: 'JSONL セッションをインポート',
  dialogTitle: 'JSONL セッションをインポート',
  dialogDescription:
    'Qwen のチャット記録 JSONL ファイル（最大 1 GiB）をアップロードして、継続可能なクラウドセッションを作成します。',
  fileLabel: 'セッション JSONL ファイル',
  filePickButton: '.jsonl ファイルを選択',
  fileChangeButton: 'ファイルを変更',
  fileDropHint:
    '.jsonl ファイルをここにドロップするか端末から選択してください。大きなファイルは分割アップロードされます。',
  fileEmptyHint:
    '最大 1 GiB。オブジェクトストレージへチャンク単位で直接送信されます。',
  uploadModeSinglePut: '直接アップロード',
  uploadModeMultipart: '分割アップロード',
  workspaceLabel: '対象ワークスペース',
  workspaceUnboundOption: 'ワークスペースなし（未紐付け）',
  titleLabel: 'セッションタイトル（任意）',
  titlePlaceholder: 'JSONL ファイルから自動検出',
  modelLabel: 'モデル（任意）',
  modelDefaultOption: 'デフォルトモデル',
  approvalModeLabel: '承認モード',
  submitButton: 'インポート開始',
  cancelButton: 'キャンセル',
  cancelImportButton: 'インポートを中止',
  cancellingButton: '中止中…',
  closeButton: '閉じる',
  retryButton: '再試行',
  openSessionButton: 'セッションを開く',
  stageInitiating: 'アップロードを準備中…',
  stageUploading: 'セッションファイルをアップロード中…',
  stageStarting: 'アップロードを検証しインポートをキュー登録中…',
  stageProcessing: 'セッションをインポート中…',
  uploadPartsProgress: (completed, total) => `${completed} / ${total} チャンク`,
  turnsProgress: (imported, total) => `${imported} / ${total} ターン`,
  phaseLabels: {
    awaiting_upload: 'アップロード待ち',
    queued: 'ワーカー待機中',
    indexing: 'JSONL レコードを解析中',
    ingesting_public: '会話履歴をインポート中',
    ingesting_journal: 'アクティブコンテキストを構築中',
    finalizing: 'セッションを確定中',
    completed: 'インポート完了',
    failed: 'インポート失敗',
    cancelled: 'インポート中止',
    expired: 'アップロード期限切れ',
  },
  succeededTitle: 'セッションをインポートしました',
  succeededDescription:
    '会話履歴とアクティブコンテキストの準備が整いました。セッションを開いて続行できます。',
  reportTurnsLabel: 'インポートされたターン',
  reportContextLabel: 'アクティブコンテキスト',
  reportSkippedLabel: 'スキップされたレコード',
  reportTruncatedLabel: '切り詰められた大型項目',
  reportClosedToolsLabel: '未完了ツール呼び出しの自動補完',
  boundaryFullHistory: 'すべての履歴をアクティブコンテキストに保持',
  boundaryCompaction: (hotTurns, coldTurns) =>
    hotTurns !== undefined && coldTurns !== undefined
      ? `圧縮境界で分割（アクティブ ${hotTurns} / アーカイブ ${coldTurns} ターン）`
      : '最新の圧縮境界で分割',
  boundaryTailWindow: (hotTurns, coldTurns) =>
    hotTurns !== undefined && coldTurns !== undefined
      ? `末尾ウィンドウで分割（アクティブ ${hotTurns} / アーカイブ ${coldTurns} ターン）`
      : '直近のターンをアクティブコンテキストに保持',
  boundaryEmpty: '空の履歴',
  diagnosticsToggle: (count) => `インポート診断（${count}）`,
  diagnosticLine: (line) => `${line} 行目`,
  cancelledTitle: 'インポートを中止しました',
  cancelledDescription:
    'アップロードを中断し、一時データをクリーンアップしました。',
  failedTitle: 'インポートに失敗しました',
  errors: {
    empty_file:
      '選択されたファイルが空です。空でない JSONL ファイルを選択してください。',
    file_too_large: '選択されたファイルが 1 GiB の上限を超えています。',
    import_file_too_large:
      'ファイルがサーバーの最大インポートサイズを超えています。',
    session_import_disabled:
      'このサーバーではクラウドセッションインポートが無効です。',
    session_import_unavailable:
      'インポート用ストレージが一時的に利用できません。しばらくしてから再試行してください。',
    session_import_concurrency_limit:
      '同時インポート数の上限に達しています。既存のタスクが完了してから再試行してください。',
    session_import_expired:
      'アップロード期限が切れました。新しくインポートを開始してください。',
    workspace_not_found:
      '選択したワークスペースが見つからないかアクセスできません。',
    workspace_forbidden:
      'このワークスペースにセッションを作成する権限がありません。',
    workspace_unavailable: '選択したワークスペースは現在利用できません。',
    workspace_execution_unavailable:
      'この外部ワークスペースではクラウドセッションインポートは利用できません。',
    missing_etag:
      'チャンクのアップロードは成功しましたが ETag ヘッダーを取得できませんでした（バケットの CORS 設定を確認してください）。',
    upload_failed:
      'オブジェクトストレージへのアップロードに失敗しました。ネットワークまたは CORS 設定を確認してください。',
    unauthorized: '再度サインインしてからインポートしてください。',
    invalid_request:
      'インポート設定が拒否されました。入力内容を確認して再試行してください。',
    import_failed: 'セッションをインポートできませんでした。',
  },
};

export const MANAGED_SESSION_IMPORT_MESSAGES: Record<
  WebShellLanguage,
  ManagedSessionImportMessages
> = {
  en: EN,
  'zh-CN': ZH_CN,
  'zh-TW': ZH_TW,
  ru: RU,
  ar: AR,
  ja: JA,
};

export function useManagedSessionImportMessages(): ManagedSessionImportMessages {
  return MANAGED_SESSION_IMPORT_MESSAGES[useI18n().language] ?? EN;
}
