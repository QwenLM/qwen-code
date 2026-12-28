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
  'portable.exportFilesHint':
    'Conversation history is always in the ZIP. You can also include files saved by this session that you have permission to read.',
  'portable.exportFiles': 'Include session files',
  'portable.importFiles': 'Import session files',
  'portable.historyOnly': 'History only',
  'portable.historyAndFiles': 'History and files',
  'portable.originalPaths':
    'Keep workspace paths. Stop if a file already exists.',
  'portable.copyPath': 'Copy workspace files to imports/<new session ID>/',
  'portable.noFiles': 'No files in ZIP',
  'portable.incomplete':
    'File list incomplete. The ZIP contains only the conversation history.',
  'portable.included': 'Files in ZIP',
  'portable.restored': 'Files restored',
  'portable.skipped': 'File not imported',
  'portable.missing': 'File missing',
  'portable.denied': 'Access denied',
  'portable.unsupported': 'File unavailable',
  'portable.too_large': 'File too large',
  'portable.reference': 'Reference only',
  'portable.changed': 'File changed and was not included',
  'portable.transfer': 'Move to another instance',
  'portable.includeFiles': 'Include session files',
  'portable.fileWaiting': 'Awaiting confirmation',
  'portable.fileUnverified': 'Destination unverified',
  'portable.instance': 'Destination instance',
  'portable.confirmMove': 'Confirm move',
  'portable.retryMove': 'Retry move',
  'portable.moving': 'Moving session…',
  'portable.noLinks':
    'No authorized instances. Configure a session transfer link on the source daemon.',
  'portable.noTargets': 'No available workspaces on this instance.',
  'portable.moveHistory':
    'Only the history will move. Files stay here. The source session is removed after verification.',
  'portable.moveFiles':
    'After verification, the source session is removed. Shared files and files with uncertain ownership stay here.',
  'portable.awaiting_confirmation':
    'Waiting for confirmation from the destination. Check the status before retrying.',
  'portable.cleanup_pending':
    'The destination has a verified copy. Retry the move to finish cleanup on this instance.',
  'portable.source_changed':
    'The source changed. Cleanup stopped. Check both copies.',
  'portable.target_changed':
    'The destination changed. Cleanup stopped. Check both copies.',
  'portable.completed': 'Session moved',
  'portable.moveFailed': 'The destination did not accept the session.',
  'portable.moveBusy':
    'A move is in progress. After a restart, wait up to 60 seconds and retry.',
  'portable.moveUnknown':
    'The outcome is unknown. Check the status before retrying.',
  'portable.mismatch':
    'The response does not match this move. Check both instances.',
  'portable.retained': 'Kept at source',
  'portable.released': 'Released at source',
  'portable.filePending': 'Source cleanup pending',
  'portable.ownership_unverified': 'Exclusive ownership could not be verified',
  'portable.file_changed': 'File changed',
  'portable.cleanup_unconfirmed': 'Cleanup could not be confirmed',
  'portable.recovery_bundle_unavailable': 'Recovery archive unavailable',
  'portable.restoredFile': 'Restored at destination',
  'portable.stopTracking': 'Stop tracking',
  'portable.stopHint':
    'This only clears the reminder in this tab. It does not cancel the move.',
  'portable.moveNotFound':
    'No record of this move. Check both instances before starting a new move.',
  'portable.moveTo': 'Move to',
  'portable.selectInstance': 'Choose an instance',
  'portable.selectWorkspace': 'Choose a workspace',
  'portable.source': 'Source',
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
  'portable.exportFilesHint':
    'ZIP 始终包含对话历史，也可以带上本任务生成且你有权读取的文件。',
  'portable.exportFiles': '同时导出任务文件',
  'portable.importFiles': '同时导入任务文件',
  'portable.historyOnly': '仅对话历史',
  'portable.historyAndFiles': '历史记录和文件',
  'portable.originalPaths': '保留工作区相对路径，如有同名文件则停止。',
  'portable.copyPath': '工作区文件另存到 imports/<新任务 ID>/',
  'portable.noFiles': '包内没有文件',
  'portable.incomplete': '文件清单不完整，ZIP 包只保留了对话历史。',
  'portable.included': '已打包文件',
  'portable.restored': '已恢复文件',
  'portable.skipped': '未导入',
  'portable.missing': '文件缺失',
  'portable.denied': '无权读取',
  'portable.unsupported': '暂不支持此文件',
  'portable.too_large': '文件过大',
  'portable.reference': '仅保留引用',
  'portable.changed': '文件已变化，未包含',
  'portable.transfer': '移动到其他实例',
  'portable.includeFiles': '同时移动任务文件',
  'portable.fileWaiting': '等待确认',
  'portable.fileUnverified': '目标文件尚未核实',
  'portable.instance': '目标实例',
  'portable.confirmMove': '确认移动',
  'portable.retryMove': '重试移动',
  'portable.moving': '正在移动任务…',
  'portable.noLinks': '没有已授权的实例。请在源端守护进程中配置任务传输连接。',
  'portable.noTargets': '该实例没有可用的工作区。',
  'portable.moveHistory':
    '仅移动对话历史，文件留在源端。验证通过后将移除源端任务。',
  'portable.moveFiles':
    '验证通过后将移除源端任务。共享文件和归属不明的文件会留在源端。',
  'portable.awaiting_confirmation': '正在等待目标端确认。重试前请先查询进度。',
  'portable.cleanup_pending': '目标端的副本已验证。请重试移动，完成源端清理。',
  'portable.source_changed': '源端有变化，已停止清理。请核对两端的任务。',
  'portable.target_changed': '目标端有变化，已停止清理。请核对两端的任务。',
  'portable.completed': '任务已移动',
  'portable.moveFailed': '目标端未接收任务。',
  'portable.moveBusy': '任务正在移动。若刚重启服务，请等待最多 60 秒后重试。',
  'portable.moveUnknown': '尚未确认移动结果。重试前请先查询进度。',
  'portable.mismatch': '返回结果与本次移动不符。请检查两个实例。',
  'portable.retained': '已保留在源端',
  'portable.released': '源端已释放',
  'portable.filePending': '等待源端清理',
  'portable.ownership_unverified': '无法确认该文件仅归此任务所有',
  'portable.file_changed': '文件已变化',
  'portable.cleanup_unconfirmed': '无法确认清理结果',
  'portable.recovery_bundle_unavailable': '恢复包不可用',
  'portable.restoredFile': '已恢复到目标端',
  'portable.stopTracking': '停止跟踪',
  'portable.stopHint': '仅清除此标签页中的提醒，不会取消移动。',
  'portable.moveNotFound':
    '未找到本次移动记录。再次发起移动前，请检查两个实例。',
  'portable.moveTo': '移至',
  'portable.selectInstance': '选择实例',
  'portable.selectWorkspace': '选择工作区',
  'portable.source': '源端',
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
  'portable.exportFilesHint':
    'ZIP 一律包含對話記錄，也可以附上本任務產生且你有權讀取的檔案。',
  'portable.exportFiles': '同時匯出任務檔案',
  'portable.importFiles': '同時匯入任務檔案',
  'portable.historyOnly': '僅對話記錄',
  'portable.historyAndFiles': '歷史記錄和檔案',
  'portable.originalPaths': '保留工作區相對路徑，若有同名檔案則停止。',
  'portable.copyPath': '工作區檔案另存至 imports/<新任務 ID>/',
  'portable.noFiles': '套件內沒有檔案',
  'portable.incomplete': '檔案清單不完整，ZIP 包只保留了對話記錄。',
  'portable.included': '已封裝檔案',
  'portable.restored': '已還原檔案',
  'portable.skipped': '未匯入',
  'portable.missing': '檔案遺失',
  'portable.denied': '無權讀取',
  'portable.unsupported': '暫不支援此檔案',
  'portable.too_large': '檔案過大',
  'portable.reference': '僅保留參照',
  'portable.changed': '檔案已變更，未包含',
  'portable.transfer': '移至其他實例',
  'portable.includeFiles': '同時移動任務檔案',
  'portable.fileWaiting': '等待確認',
  'portable.fileUnverified': '目標檔案尚未確認',
  'portable.instance': '目標實例',
  'portable.confirmMove': '確認移動',
  'portable.retryMove': '重試移動',
  'portable.moving': '正在移動任務…',
  'portable.noLinks':
    '沒有已授權的實例。請在來源端的背景程式中設定任務傳輸連線。',
  'portable.noTargets': '此實例沒有可用的工作區。',
  'portable.moveHistory':
    '只移動對話記錄，檔案保留在來源端。驗證通過後會移除來源端的任務。',
  'portable.moveFiles':
    '驗證通過後會移除來源端的任務。共用檔案和歸屬不明的檔案會保留在來源端。',
  'portable.awaiting_confirmation': '正在等待目標端確認。重試前請先查詢進度。',
  'portable.cleanup_pending':
    '目標端的副本已通過驗證。請重試移動，完成來源端的清理。',
  'portable.source_changed': '來源端有變更，已停止清理。請核對兩端的任務。',
  'portable.target_changed': '目標端有變更，已停止清理。請核對兩端的任務。',
  'portable.completed': '任務已移動',
  'portable.moveFailed': '目標端未接收任務。',
  'portable.moveBusy':
    '任務正在移動。若剛重新啟動服務，請等待最多 60 秒後重試。',
  'portable.moveUnknown': '尚未確認移動結果。重試前請先查詢進度。',
  'portable.mismatch': '回傳結果與這次移動不符。請檢查兩個實例。',
  'portable.retained': '已保留在來源端',
  'portable.released': '來源端已釋放',
  'portable.filePending': '等待來源端清理',
  'portable.ownership_unverified': '無法確認此檔案僅屬於這項任務',
  'portable.file_changed': '檔案已變更',
  'portable.cleanup_unconfirmed': '無法確認清理結果',
  'portable.recovery_bundle_unavailable': '復原套件無法使用',
  'portable.restoredFile': '已還原至目標端',
  'portable.stopTracking': '停止追蹤',
  'portable.stopHint': '只會清除此分頁中的提醒，不會取消移動。',
  'portable.moveNotFound': '找不到這次移動的記錄。再次移動前，請檢查兩個實例。',
  'portable.moveTo': '移至',
  'portable.selectInstance': '選擇實例',
  'portable.selectWorkspace': '選擇工作區',
  'portable.source': '來源端',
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
  'portable.exportFilesHint':
    'История диалога всегда входит в ZIP. Можно добавить созданные в сессии файлы, доступные для чтения.',
  'portable.exportFiles': 'Включить файлы сессии',
  'portable.importFiles': 'Импортировать файлы сессии',
  'portable.historyOnly': 'Только история',
  'portable.historyAndFiles': 'История и файлы',
  'portable.originalPaths':
    'Сохранить пути в рабочей области. Если файл уже существует, импорт остановится.',
  'portable.copyPath': 'Копировать файлы в imports/<новый ID сессии>/',
  'portable.noFiles': 'В ZIP нет файлов',
  'portable.incomplete':
    'Список файлов неполный. В ZIP сохранена только история диалога.',
  'portable.included': 'Файлы в ZIP',
  'portable.restored': 'Файлы восстановлены',
  'portable.skipped': 'Файл не импортирован',
  'portable.missing': 'Файл отсутствует',
  'portable.denied': 'Нет доступа',
  'portable.unsupported': 'Файл недоступен',
  'portable.too_large': 'Файл слишком большой',
  'portable.reference': 'Только ссылка',
  'portable.changed': 'Изменённый файл не включён',
  'portable.transfer': 'Перенести в другой экземпляр',
  'portable.includeFiles': 'Включить файлы сессии',
  'portable.fileWaiting': 'Ожидание подтверждения',
  'portable.fileUnverified': 'Файл в месте назначения не проверен',
  'portable.instance': 'Целевой экземпляр',
  'portable.confirmMove': 'Подтвердить перенос',
  'portable.retryMove': 'Повторить перенос',
  'portable.moving': 'Перенос сессии…',
  'portable.noLinks':
    'Нет разрешённых экземпляров. Настройте подключение для переноса сессий в исходном демоне.',
  'portable.noTargets': 'В этом экземпляре нет доступных рабочих областей.',
  'portable.moveHistory':
    'Переносится только история. Файлы останутся здесь. После проверки исходная сессия будет удалена.',
  'portable.moveFiles':
    'После проверки исходная сессия будет удалена. Общие файлы и файлы с неясной принадлежностью останутся здесь.',
  'portable.awaiting_confirmation':
    'Ожидается подтверждение от получателя. Перед повтором проверьте статус.',
  'portable.cleanup_pending':
    'Копия у получателя проверена. Повторите перенос, чтобы завершить очистку здесь.',
  'portable.source_changed':
    'Источник изменился. Очистка остановлена. Проверьте обе копии.',
  'portable.target_changed':
    'Место назначения изменилось. Очистка остановлена. Проверьте обе копии.',
  'portable.completed': 'Сессия перенесена',
  'portable.moveFailed': 'Получатель не принял сессию.',
  'portable.moveBusy':
    'Идёт перенос. После перезапуска подождите до 60 секунд и повторите попытку.',
  'portable.moveUnknown':
    'Результат переноса неизвестен. Перед повтором проверьте статус.',
  'portable.mismatch':
    'Ответ не соответствует этому переносу. Проверьте оба экземпляра.',
  'portable.retained': 'Сохранён у источника',
  'portable.released': 'Освобождён у источника',
  'portable.filePending': 'Ожидается очистка у источника',
  'portable.ownership_unverified':
    'Не удалось подтвердить, что файл принадлежит только этой сессии',
  'portable.file_changed': 'Файл изменён',
  'portable.cleanup_unconfirmed': 'Не удалось подтвердить очистку',
  'portable.recovery_bundle_unavailable': 'Архив восстановления недоступен',
  'portable.restoredFile': 'Восстановлен у получателя',
  'portable.stopTracking': 'Не отслеживать',
  'portable.stopHint':
    'Будет удалено только напоминание в этой вкладке. Перенос продолжится.',
  'portable.moveNotFound':
    'Запись о переносе не найдена. Проверьте оба экземпляра перед новым переносом.',
  'portable.moveTo': 'Перенести в',
  'portable.selectInstance': 'Выберите экземпляр',
  'portable.selectWorkspace': 'Выберите рабочую область',
  'portable.source': 'Источник',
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
  'portable.exportFilesHint':
    'يتضمّن ملف ZIP سجل المحادثة دائمًا. يمكنك أيضًا تضمين ملفات الجلسة التي تملك صلاحية قراءتها.',
  'portable.exportFiles': 'تضمين ملفات الجلسة',
  'portable.importFiles': 'استيراد ملفات الجلسة',
  'portable.historyOnly': 'السجل فقط',
  'portable.historyAndFiles': 'السجل والملفات',
  'portable.originalPaths':
    'تُحفظ المسارات النسبية في مساحة العمل. يتوقف الاستيراد إذا كان الملف موجودًا.',
  'portable.copyPath': 'نسخ ملفات مساحة العمل إلى imports/<new session ID>/',
  'portable.noFiles': 'لا توجد ملفات في ZIP',
  'portable.incomplete':
    'قائمة الملفات غير مكتملة. يتضمن ملف ZIP سجل المحادثة فقط.',
  'portable.included': 'الملفات في ZIP',
  'portable.restored': 'الملفات المستعادة',
  'portable.skipped': 'لم يُستورد الملف',
  'portable.missing': 'الملف مفقود',
  'portable.denied': 'الوصول مرفوض',
  'portable.unsupported': 'الملف غير متاح',
  'portable.too_large': 'الملف كبير جدًا',
  'portable.reference': 'مرجع فقط',
  'portable.changed': 'لم يتم تضمين الملف لأنه تغيّر',
  'portable.transfer': 'نقل إلى مثيل آخر',
  'portable.includeFiles': 'تضمين ملفات الجلسة',
  'portable.fileWaiting': 'بانتظار التأكيد',
  'portable.fileUnverified': 'لم يتم التحقق من الملف في الوجهة',
  'portable.instance': 'المثيل الوجهة',
  'portable.confirmMove': 'تأكيد النقل',
  'portable.retryMove': 'إعادة محاولة النقل',
  'portable.moving': 'جارٍ نقل الجلسة…',
  'portable.noLinks':
    'لا توجد مثيلات مصرّح بها. اضبط اتصال نقل الجلسات في خدمة الخلفية على المثيل المصدر.',
  'portable.noTargets': 'لا توجد مساحات عمل متاحة على هذا المثيل.',
  'portable.moveHistory':
    'سيُنقل سجل المحادثة فقط وستبقى الملفات هنا. ستُزال الجلسة من المصدر بعد التحقّق.',
  'portable.moveFiles':
    'ستُزال الجلسة من المصدر بعد التحقّق. ستبقى هنا الملفات المشتركة والملفات التي لم تتأكّد ملكيتها.',
  'portable.awaiting_confirmation':
    'بانتظار تأكيد الوجهة. تحقّق من الحالة قبل إعادة المحاولة.',
  'portable.cleanup_pending':
    'تم التحقّق من النسخة في الوجهة. أعد محاولة النقل لإكمال التنظيف على هذا المثيل.',
  'portable.source_changed': 'تغيّر المصدر وتوقّف التنظيف. راجع النسختين.',
  'portable.target_changed': 'تغيّرت الوجهة وتوقّف التنظيف. راجع النسختين.',
  'portable.completed': 'تم نقل الجلسة',
  'portable.moveFailed': 'لم تقبل الوجهة الجلسة.',
  'portable.moveBusy':
    'النقل جارٍ. بعد إعادة التشغيل، انتظر حتى 60 ثانية ثم أعد المحاولة.',
  'portable.moveUnknown':
    'نتيجة النقل غير معروفة. تحقّق من الحالة قبل إعادة المحاولة.',
  'portable.mismatch': 'الرد لا يطابق عملية النقل هذه. تحقّق من كلا المثيلين.',
  'portable.retained': 'تم الاحتفاظ به في المصدر',
  'portable.released': 'تم تحريره في المصدر',
  'portable.filePending': 'بانتظار التنظيف في المصدر',
  'portable.ownership_unverified':
    'تعذّر التأكّد من أن الملف يخصّ هذه الجلسة وحدها',
  'portable.file_changed': 'تغيّر الملف',
  'portable.cleanup_unconfirmed': 'تعذّر تأكيد التنظيف',
  'portable.recovery_bundle_unavailable': 'أرشيف الاستعادة غير متاح',
  'portable.restoredFile': 'تمت استعادته في الوجهة',
  'portable.stopTracking': 'إيقاف التتبّع',
  'portable.stopHint':
    'سيُحذف التذكير من علامة التبويب هذه فقط. لن يُلغى النقل.',
  'portable.moveNotFound':
    'لم يُعثر على سجلّ لهذا النقل. تحقّق من كلا المثيلين قبل بدء نقل جديد.',
  'portable.moveTo': 'نقل إلى',
  'portable.selectInstance': 'اختر مثيلًا',
  'portable.selectWorkspace': 'اختر مساحة عمل',
  'portable.source': 'المصدر',
};
