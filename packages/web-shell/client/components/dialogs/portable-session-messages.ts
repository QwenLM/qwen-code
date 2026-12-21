/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

export const PORTABLE_SESSION_MESSAGES_EN = {
  'portable.export': 'Export session',
  'portable.import': 'Import sessions',
  'portable.unavailable':
    'The workspace or service changed. Reopen this dialog to select it again.',
  'portable.exportHint':
    'The ZIP contains only the conversation history. Import it into another workspace to resume the session.',
  'portable.importHint':
    'Session IDs are preserved by default. For native JSONL, keep the original <UUID>.jsonl filename.',
  'portable.download': 'Download ZIP',
  'portable.downloaded': 'History exported',
  'portable.workspace': 'Destination workspace',
  'portable.choose': 'Choose or drop ZIP or JSONL files',
  'portable.regenerate': 'Generate new session IDs',
  'portable.remove': 'Remove',
  'portable.reselect': 'Select the original file to retry',
  'portable.open': 'Open session',
  'portable.check': 'Check status',
  'portable.retry': 'Retry',
  'portable.replace': 'Choose a replacement file',
  'portable.pending': 'Importing…',
  'portable.succeeded': 'Imported',
  'portable.failed': 'Failed',
  'portable.excluded': 'File not included',
  'portable.changed': 'File changed and was not included',
};

export const PORTABLE_SESSION_MESSAGES_ZH: Record<
  keyof typeof PORTABLE_SESSION_MESSAGES_EN,
  string
> = {
  'portable.export': '导出任务',
  'portable.import': '导入任务',
  'portable.unavailable': '工作区或服务已变化，请重新打开弹窗选择。',
  'portable.exportHint':
    'ZIP 包只包含对话历史。导入其他工作区后，可以继续对话。',
  'portable.importHint':
    '默认保留任务 ID。原生 JSONL 请保留原文件名 <UUID>.jsonl。',
  'portable.download': '下载 ZIP',
  'portable.downloaded': '已导出历史',
  'portable.workspace': '目标工作区',
  'portable.choose': '点击选择或拖入 ZIP、JSONL 文件',
  'portable.regenerate': '重新生成任务 ID',
  'portable.remove': '移除',
  'portable.reselect': '重新选择原文件后重试',
  'portable.open': '打开任务',
  'portable.check': '查询进度',
  'portable.retry': '重试',
  'portable.replace': '选择替换文件',
  'portable.pending': '正在导入…',
  'portable.succeeded': '导入成功',
  'portable.failed': '操作失败',
  'portable.excluded': '未包含文件',
  'portable.changed': '文件已变化，未包含',
};

export const PORTABLE_SESSION_MESSAGES_ZH_TW: Record<
  keyof typeof PORTABLE_SESSION_MESSAGES_EN,
  string
> = {
  'portable.export': '匯出任務',
  'portable.import': '匯入任務',
  'portable.unavailable': '工作區或服務已變更，請重開對話框選擇。',
  'portable.exportHint':
    'ZIP 包只包含對話歷史。匯入其他工作區後，可以繼續對話。',
  'portable.importHint':
    '預設保留任務 ID。原生 JSONL 請保留原檔名 <UUID>.jsonl。',
  'portable.download': '下載 ZIP',
  'portable.downloaded': '已匯出歷史',
  'portable.workspace': '目標工作區',
  'portable.choose': '點選或拖入 ZIP、JSONL 檔案',
  'portable.regenerate': '重新產生任務 ID',
  'portable.remove': '移除',
  'portable.reselect': '重新選擇原始檔案後重試',
  'portable.open': '開啟任務',
  'portable.check': '查詢進度',
  'portable.retry': '重試',
  'portable.replace': '選擇替換檔案',
  'portable.pending': '正在匯入…',
  'portable.succeeded': '匯入成功',
  'portable.failed': '操作失敗',
  'portable.excluded': '未包含檔案',
  'portable.changed': '檔案已變更，未包含',
};

export const PORTABLE_SESSION_MESSAGES_RU: Record<
  keyof typeof PORTABLE_SESSION_MESSAGES_EN,
  string
> = {
  'portable.export': 'Экспорт сессии',
  'portable.import': 'Импорт сессий',
  'portable.unavailable':
    'Рабочая область или сервис изменились. Откройте диалог снова.',
  'portable.exportHint':
    'ZIP содержит только историю диалога. Импортируйте его в другую рабочую область, чтобы продолжить.',
  'portable.importHint':
    'По умолчанию ID сессий сохраняются. Для исходного JSONL оставьте имя <UUID>.jsonl.',
  'portable.download': 'Скачать ZIP',
  'portable.downloaded': 'История экспортирована',
  'portable.workspace': 'Целевая рабочая область',
  'portable.choose': 'Выберите или перетащите файлы ZIP или JSONL',
  'portable.regenerate': 'Создать новые ID сессий',
  'portable.remove': 'Убрать',
  'portable.reselect': 'Повторно выберите исходный файл',
  'portable.open': 'Открыть сессию',
  'portable.check': 'Проверить статус',
  'portable.retry': 'Повторить',
  'portable.replace': 'Выберите файл для замены',
  'portable.pending': 'Импорт…',
  'portable.succeeded': 'Импортировано',
  'portable.failed': 'Не удалось выполнить',
  'portable.excluded': 'Файл не включён',
  'portable.changed': 'Изменённый файл не включён',
};

export const PORTABLE_SESSION_MESSAGES_AR: Record<
  keyof typeof PORTABLE_SESSION_MESSAGES_EN,
  string
> = {
  'portable.export': 'تصدير الجلسة',
  'portable.import': 'استيراد الجلسات',
  'portable.unavailable':
    'تغيّرت مساحة العمل أو الخدمة. أعد فتح النافذة للاختيار من جديد.',
  'portable.exportHint':
    'يتضمّن ملف ZIP سجل المحادثة فقط. استورده إلى مساحة عمل أخرى لمتابعة الجلسة.',
  'portable.importHint':
    'تبقى معرّفات الجلسات كما هي افتراضيًا. احتفظ باسم الملف الأصلي <UUID>.jsonl عند استيراد JSONL.',
  'portable.download': 'تنزيل ZIP',
  'portable.downloaded': 'تم تصدير السجل',
  'portable.workspace': 'مساحة العمل الوجهة',
  'portable.choose': 'اختر ملفات ZIP أو JSONL أو أسقطها هنا',
  'portable.regenerate': 'إنشاء معرّفات جديدة للجلسات',
  'portable.remove': 'إزالة',
  'portable.reselect': 'حدد الملف الأصلي للمحاولة مجددًا',
  'portable.open': 'فتح الجلسة',
  'portable.check': 'التحقّق من الحالة',
  'portable.retry': 'إعادة المحاولة',
  'portable.replace': 'اختر ملفًا بديلًا',
  'portable.pending': 'جارٍ الاستيراد…',
  'portable.succeeded': 'تم الاستيراد',
  'portable.failed': 'تعذّر إكمال العملية',
  'portable.excluded': 'الملف غير مضمّن',
  'portable.changed': 'لم يتم تضمين الملف لأنه تغيّر',
};
