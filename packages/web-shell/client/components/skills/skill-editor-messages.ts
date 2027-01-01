/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Replaced with `skill-editor-messages.transcript-stub.ts` during
 * `--mode transcript` builds so exported HTML documents stay within budget.
 */

type MessageEntry =
  | string
  | ((vars?: Record<string, string | number>) => string);

export const SKILL_EDITOR_MESSAGES_EN: Record<string, MessageEntry> = {
  'skills.create.action': 'New skill',
  'skills.create.title': 'New skill',
  'skills.create.description':
    'Create a new skill with a starter SKILL.md manifest.',
  'skills.create.name': 'Skill name',
  'skills.create.namePlaceholder': 'e.g. code-review',
  'skills.create.descriptionLabel': 'Description',
  'skills.create.descriptionPlaceholder': 'What this skill helps the agent do',
  'skills.create.bodyLabel': 'Instructions (optional)',
  'skills.create.bodyPlaceholder':
    'Optional markdown instructions added after the frontmatter…',
  'skills.create.submit': 'Create skill',
  'skills.create.creating': 'Creating…',
  'skills.create.succeeded': (v) => `Skill “${v?.['name'] ?? ''}” created.`,
  'skills.create.failed': 'Failed to create skill.',
  'skills.create.error.descriptionRequired': 'Enter a skill description.',
  'skills.create.error.nameTooLong':
    'Use at most 256 characters for the skill name.',
  'skills.create.error.invalidDescription':
    'Enter a description of 1 to 1024 characters without control characters.',
  'skills.create.error.invalidManifest':
    'Enter valid skill instructions without control characters or binary content.',
  'skills.create.error.alreadyExists':
    'A skill with this name already exists in the selected scope.',
  'skills.create.error.bodyTooLarge':
    'The instructions exceed the size limit for a new skill: SKILL.md must stay under 1 MiB including its frontmatter, leaving about 1,020 KiB for instructions.',
  'skills.create.shadowed': (v) =>
    `Skill “${v?.['name'] ?? ''}” was created, but it is hidden by a higher-priority skill with the same name.`,
  'skills.files.title': 'Files',
  'skills.files.readOnly': 'Read-only',
  'skills.files.loading': 'Loading files…',
  'skills.files.loadingFile': 'Loading file…',
  'skills.files.empty': 'No files found in this skill directory.',
  'skills.files.selectPrompt': 'Select a file to view its contents.',
  'skills.files.newFile': 'New file',
  'skills.files.newFilePlaceholder': 'e.g. references/guide.md',
  'skills.files.add': 'Add',
  'skills.files.save': 'Save',
  'skills.files.saving': 'Saving…',
  'skills.files.saved': 'Saved',
  'skills.files.discard': 'Discard',
  'skills.files.modified': 'Unsaved',
  'skills.files.deleteFile': 'Delete file',
  'skills.files.deleteConfirmTitle': 'Delete file?',
  'skills.files.deleteConfirmDescription': (v) =>
    `Delete “${v?.['path'] ?? ''}”? This cannot be undone.`,
  'skills.files.binaryNotice': 'Binary files cannot be edited inline.',
  'skills.files.tooLargeNotice':
    'This file exceeds the 1 MiB inline editor limit.',
  'skills.files.unsavedTitle': 'Discard unsaved changes?',
  'skills.files.unsavedDescription':
    'You have unsaved changes in the current file. Leaving now will discard them.',
  'skills.files.unsavedDiscard': 'Discard changes',
  'skills.files.unsavedStay': 'Keep editing',
  'skills.files.error.loadList': 'Failed to load skill files.',
  'skills.files.error.loadFile': 'Failed to load file content.',
  'skills.files.error.save': 'Failed to save file.',
  'skills.files.error.delete': 'Failed to delete file.',
  'skills.files.error.invalidPath':
    'Enter a relative file path without “..” or leading slashes.',
  'skills.files.error.pathExists': 'A file with this path already exists.',
  'skills.files.error.readOnly':
    'This skill is read-only and cannot be edited.',
  'skills.refresh.action': 'Refresh from source',
  'skills.refresh.title': 'Refresh skill from source',
  'skills.refresh.description':
    'Download the latest files from the recorded GitHub source. Matching files are replaced and local-only files not present upstream are removed.',
  'skills.refresh.sourceLabel': 'Source',
  'skills.refresh.lastUpdated': 'Last updated',
  'skills.refresh.unsavedWarning':
    'You have unsaved edits in the editor. Refreshing will overwrite files and remove local-only files not present upstream.',
  'skills.refresh.submit': 'Refresh now',
  'skills.refresh.refreshing': 'Refreshing…',
  'skills.refresh.upToDate': 'Already up to date. No files changed.',
  'skills.refresh.summary': (v) =>
    `${v?.['added'] ?? 0} added, ${v?.['updated'] ?? 0} updated, ${v?.['removed'] ?? 0} removed, ${v?.['unchanged'] ?? 0} unchanged`,
  'skills.refresh.added': 'Added',
  'skills.refresh.updated': 'Updated',
  'skills.refresh.removed': 'Removed',
  'skills.refresh.failed': 'Failed to refresh skill from source.',
  'skills.refresh.done': 'Done',
};

export const SKILL_EDITOR_MESSAGES_ZH: Record<string, MessageEntry> = {
  'skills.create.action': '新建技能',
  'skills.create.title': '新建技能',
  'skills.create.description':
    '按标准目录结构创建包含初始 SKILL.md 模板的新技能。',
  'skills.create.name': '技能名称',
  'skills.create.namePlaceholder': '例如：code-review',
  'skills.create.descriptionLabel': '描述',
  'skills.create.descriptionPlaceholder': '说明该技能帮助智能体完成的任务',
  'skills.create.bodyLabel': '说明内容（可选）',
  'skills.create.bodyPlaceholder':
    '可选：填写在 YAML 元数据之后的 Markdown 正文…',
  'skills.create.submit': '创建技能',
  'skills.create.creating': '创建中…',
  'skills.create.succeeded': (v) => `技能“${v?.['name'] ?? ''}”创建成功。`,
  'skills.create.failed': '创建技能失败。',
  'skills.create.error.descriptionRequired': '请输入技能描述。',
  'skills.create.error.nameTooLong': '技能名称最多 256 个字符。',
  'skills.create.error.invalidDescription':
    '请输入 1 至 1024 个字符的描述，且不能包含控制字符。',
  'skills.create.error.invalidManifest':
    '请输入不含控制字符或二进制内容的有效技能说明。',
  'skills.create.error.alreadyExists': '所选范围内已存在同名技能。',
  'skills.create.error.bodyTooLarge':
    '说明内容超过新建技能的大小上限：包含 frontmatter 的完整 SKILL.md 需小于 1 MiB，正文最多约 1020 KiB。',
  'skills.create.shadowed': (v) =>
    `技能“${v?.['name'] ?? ''}”已创建，但被同名的高优先级技能遮蔽。`,
  'skills.files.title': '文件',
  'skills.files.readOnly': '只读',
  'skills.files.loading': '正在加载文件…',
  'skills.files.loadingFile': '正在加载文件内容…',
  'skills.files.empty': '该技能目录下暂无文件。',
  'skills.files.selectPrompt': '请选择左侧文件以查看内容。',
  'skills.files.newFile': '新建文件',
  'skills.files.newFilePlaceholder': '例如：references/guide.md',
  'skills.files.add': '添加',
  'skills.files.save': '保存',
  'skills.files.saving': '保存中…',
  'skills.files.saved': '已保存',
  'skills.files.discard': '放弃修改',
  'skills.files.modified': '未保存',
  'skills.files.deleteFile': '删除文件',
  'skills.files.deleteConfirmTitle': '删除文件？',
  'skills.files.deleteConfirmDescription': (v) =>
    `确定删除“${v?.['path'] ?? ''}”吗？此操作无法撤销。`,
  'skills.files.binaryNotice': '二进制文件暂不支持在线编辑。',
  'skills.files.tooLargeNotice': '该文件超过 1 MiB 在线编辑限制。',
  'skills.files.unsavedTitle': '放弃未保存的更改？',
  'skills.files.unsavedDescription':
    '当前文件有尚未保存的更改，继续离开将丢失这些修改。',
  'skills.files.unsavedDiscard': '放弃更改',
  'skills.files.unsavedStay': '继续编辑',
  'skills.files.error.loadList': '加载技能文件列表失败。',
  'skills.files.error.loadFile': '加载文件内容失败。',
  'skills.files.error.save': '保存文件失败。',
  'skills.files.error.delete': '删除文件失败。',
  'skills.files.error.invalidPath':
    '请输入相对文件路径，不能包含 “..” 或以斜杠开头。',
  'skills.files.error.pathExists': '该路径的文件已存在。',
  'skills.files.error.readOnly': '该技能为只读，无法编辑。',
  'skills.refresh.action': '从来源刷新',
  'skills.refresh.title': '从来源刷新技能',
  'skills.refresh.description':
    '从已记录的 GitHub 来源下载最新文件，替换匹配文件，并移除远端不存在的本地文件。',
  'skills.refresh.sourceLabel': '来源地址',
  'skills.refresh.lastUpdated': '上次更新',
  'skills.refresh.unsavedWarning':
    '编辑器中存在未保存的修改，刷新会覆盖文件并移除远端不存在的本地文件。',
  'skills.refresh.submit': '立即刷新',
  'skills.refresh.refreshing': '刷新中…',
  'skills.refresh.upToDate': '已是最新，没有文件变更。',
  'skills.refresh.summary': (v) =>
    `新增 ${v?.['added'] ?? 0} 个，更新 ${v?.['updated'] ?? 0} 个，移除 ${v?.['removed'] ?? 0} 个，未变更 ${v?.['unchanged'] ?? 0} 个`,
  'skills.refresh.added': '新增',
  'skills.refresh.updated': '更新',
  'skills.refresh.removed': '移除',
  'skills.refresh.failed': '从来源刷新技能失败。',
  'skills.refresh.done': '完成',
};

export const SKILL_EDITOR_MESSAGES_ZH_TW: Record<string, MessageEntry> = {
  'skills.create.action': '建立技能',
  'skills.create.title': '建立技能',
  'skills.create.description':
    '依標準目錄結構建立包含初始 SKILL.md 範本的新技能。',
  'skills.create.name': '技能名稱',
  'skills.create.namePlaceholder': '例如：code-review',
  'skills.create.descriptionLabel': '說明',
  'skills.create.descriptionPlaceholder': '說明此技能協助智慧體完成的任務',
  'skills.create.bodyLabel': '說明內容（選填）',
  'skills.create.bodyPlaceholder':
    '選填：填寫於 YAML 中繼資料之後的 Markdown 正文…',
  'skills.create.submit': '建立技能',
  'skills.create.creating': '建立中…',
  'skills.create.succeeded': (v) => `技能“${v?.['name'] ?? ''}”建立成功。`,
  'skills.create.failed': '建立技能失敗。',
  'skills.create.error.descriptionRequired': '請輸入技能說明。',
  'skills.create.error.nameTooLong': '技能名稱最多 256 個字元。',
  'skills.create.error.invalidDescription':
    '請輸入 1 至 1024 個字元的說明，且不能包含控制字元。',
  'skills.create.error.invalidManifest':
    '請輸入不含控制字元或二進位內容的有效技能說明。',
  'skills.create.error.alreadyExists': '所選範圍內已存在同名技能。',
  'skills.create.error.bodyTooLarge':
    '說明內容超過新建技能的大小上限：包含 frontmatter 的完整 SKILL.md 需小於 1 MiB，正文最多約 1020 KiB。',
  'skills.create.shadowed': (v) =>
    `技能“${v?.['name'] ?? ''}”已建立，但被同名的高優先順序技能遮蔽。`,
  'skills.files.title': '檔案',
  'skills.files.readOnly': '唯讀',
  'skills.files.loading': '正在載入檔案…',
  'skills.files.loadingFile': '正在載入檔案內容…',
  'skills.files.empty': '此技能目錄下尚無檔案。',
  'skills.files.selectPrompt': '請選擇左側檔案以檢視內容。',
  'skills.files.newFile': '新增檔案',
  'skills.files.newFilePlaceholder': '例如：references/guide.md',
  'skills.files.add': '新增',
  'skills.files.save': '儲存',
  'skills.files.saving': '儲存中…',
  'skills.files.saved': '已儲存',
  'skills.files.discard': '放棄變更',
  'skills.files.modified': '未儲存',
  'skills.files.deleteFile': '刪除檔案',
  'skills.files.deleteConfirmTitle': '刪除檔案？',
  'skills.files.deleteConfirmDescription': (v) =>
    `確定刪除“${v?.['path'] ?? ''}”嗎？此操作無法復原。`,
  'skills.files.binaryNotice': '二進位檔案暫不支援線上編輯。',
  'skills.files.tooLargeNotice': '此檔案超過 1 MiB 線上編輯上限。',
  'skills.files.unsavedTitle': '放棄未儲存的變更？',
  'skills.files.unsavedDescription':
    '目前檔案有尚未儲存的變更，繼續離開將遺失這些修改。',
  'skills.files.unsavedDiscard': '放棄變更',
  'skills.files.unsavedStay': '繼續編輯',
  'skills.files.error.loadList': '載入技能檔案清單失敗。',
  'skills.files.error.loadFile': '載入檔案內容失敗。',
  'skills.files.error.save': '儲存檔案失敗。',
  'skills.files.error.delete': '刪除檔案失敗。',
  'skills.files.error.invalidPath':
    '請輸入相對檔案路徑，不可包含 “..” 或以斜線開頭。',
  'skills.files.error.pathExists': '該路徑的檔案已存在。',
  'skills.files.error.readOnly': '此技能為唯讀，無法編輯。',
  'skills.refresh.action': '從來源重新整理',
  'skills.refresh.title': '從來源重新整理技能',
  'skills.refresh.description':
    '從已記錄的 GitHub 來源下載最新檔案，取代符合的檔案，並移除遠端不存在的本機檔案。',
  'skills.refresh.sourceLabel': '來源網址',
  'skills.refresh.lastUpdated': '上次更新',
  'skills.refresh.unsavedWarning':
    '編輯器中有未儲存的變更，重新整理會覆蓋檔案並移除遠端不存在的本機檔案。',
  'skills.refresh.submit': '立即重新整理',
  'skills.refresh.refreshing': '重新整理中…',
  'skills.refresh.upToDate': '已是最新，沒有檔案變更。',
  'skills.refresh.summary': (v) =>
    `新增 ${v?.['added'] ?? 0} 個，更新 ${v?.['updated'] ?? 0} 個，移除 ${v?.['removed'] ?? 0} 個，未變更 ${v?.['unchanged'] ?? 0} 個`,
  'skills.refresh.added': '新增',
  'skills.refresh.updated': '更新',
  'skills.refresh.removed': '移除',
  'skills.refresh.failed': '從來源重新整理技能失敗。',
  'skills.refresh.done': '完成',
};

export const SKILL_EDITOR_MESSAGES_RU: Record<string, MessageEntry> = {
  'skills.create.action': 'Создать навык',
  'skills.create.title': 'Создать навык',
  'skills.create.description':
    'Создайте новый навык со стартовым манифестом SKILL.md.',
  'skills.create.name': 'Название навыка',
  'skills.create.namePlaceholder': 'например, code-review',
  'skills.create.descriptionLabel': 'Описание',
  'skills.create.descriptionPlaceholder': 'Чем этот навык помогает агенту',
  'skills.create.bodyLabel': 'Инструкции (необязательно)',
  'skills.create.bodyPlaceholder':
    'Необязательный текст Markdown после frontmatter…',
  'skills.create.submit': 'Создать навык',
  'skills.create.creating': 'Создание…',
  'skills.create.succeeded': (v) => `Навык "${v?.['name'] ?? ''}" создан.`,
  'skills.create.failed': 'Не удалось создать навык.',
  'skills.create.error.descriptionRequired': 'Введите описание навыка.',
  'skills.create.error.nameTooLong':
    'Имя навыка должно содержать не более 256 символов.',
  'skills.create.error.invalidDescription':
    'Введите описание длиной от 1 до 1024 символов без управляющих символов.',
  'skills.create.error.invalidManifest':
    'Введите корректные инструкции навыка без управляющих символов и двоичных данных.',
  'skills.create.error.alreadyExists':
    'Навык с таким именем уже существует в выбранной области.',
  'skills.create.error.bodyTooLarge':
    'Инструкции превышают ограничение размера нового навыка: весь SKILL.md с frontmatter должен быть меньше 1 MiB, на инструкции остаётся около 1020 KiB.',
  'skills.create.shadowed': (v) =>
    `Навык «${v?.['name'] ?? ''}» создан, но скрыт более приоритетным навыком с тем же именем.`,
  'skills.files.title': 'Файлы',
  'skills.files.readOnly': 'Только чтение',
  'skills.files.loading': 'Загрузка файлов…',
  'skills.files.loadingFile': 'Загрузка файла…',
  'skills.files.empty': 'В каталоге навыка нет файлов.',
  'skills.files.selectPrompt': 'Выберите файл для просмотра содержимого.',
  'skills.files.newFile': 'Новый файл',
  'skills.files.newFilePlaceholder': 'например, references/guide.md',
  'skills.files.add': 'Добавить',
  'skills.files.save': 'Сохранить',
  'skills.files.saving': 'Сохранение…',
  'skills.files.saved': 'Сохранено',
  'skills.files.discard': 'Отменить',
  'skills.files.modified': 'Не сохранено',
  'skills.files.deleteFile': 'Удалить файл',
  'skills.files.deleteConfirmTitle': 'Удалить файл?',
  'skills.files.deleteConfirmDescription': (v) =>
    `Удалить "${v?.['path'] ?? ''}"? Это нельзя отменить.`,
  'skills.files.binaryNotice': 'Бинарные файлы нельзя редактировать онлайн.',
  'skills.files.tooLargeNotice':
    'Размер файла превышает ограничение редактора (1 MiB).',
  'skills.files.unsavedTitle': 'Отменить несохранённые изменения?',
  'skills.files.unsavedDescription':
    'В текущем файле есть несохранённые изменения. При уходе они будут потеряны.',
  'skills.files.unsavedDiscard': 'Отменить изменения',
  'skills.files.unsavedStay': 'Продолжить редактирование',
  'skills.files.error.loadList': 'Не удалось загрузить список файлов навыка.',
  'skills.files.error.loadFile': 'Не удалось загрузить содержимое файла.',
  'skills.files.error.save': 'Не удалось сохранить файл.',
  'skills.files.error.delete': 'Не удалось удалить файл.',
  'skills.files.error.invalidPath':
    'Введите относительный путь файла без «..» и ведущего слэша.',
  'skills.files.error.pathExists': 'Файл по этому пути уже существует.',
  'skills.files.error.readOnly':
    'Этот навык доступен только для чтения и не может быть изменён.',
  'skills.refresh.action': 'Обновить из источника',
  'skills.refresh.title': 'Обновить навык из источника',
  'skills.refresh.description':
    'Загрузить актуальные файлы из записанного источника GitHub. Совпадающие файлы будут заменены, а локальные файлы, отсутствующие в источнике, — удалены.',
  'skills.refresh.sourceLabel': 'Источник',
  'skills.refresh.lastUpdated': 'Последнее обновление',
  'skills.refresh.unsavedWarning':
    'В редакторе есть несохранённые правки. Обновление перезапишет файлы и удалит локальные файлы, отсутствующие в источнике.',
  'skills.refresh.submit': 'Обновить сейчас',
  'skills.refresh.refreshing': 'Обновление…',
  'skills.refresh.upToDate': 'Уже актуально. Изменений нет.',
  'skills.refresh.summary': (v) =>
    `добавлено: ${v?.['added'] ?? 0}, обновлено: ${v?.['updated'] ?? 0}, удалено: ${v?.['removed'] ?? 0}, без изменений: ${v?.['unchanged'] ?? 0}`,
  'skills.refresh.added': 'Добавлено',
  'skills.refresh.updated': 'Обновлено',
  'skills.refresh.removed': 'Удалено',
  'skills.refresh.failed': 'Не удалось обновить навык из источника.',
  'skills.refresh.done': 'Готово',
};

export const SKILL_EDITOR_MESSAGES_AR: Record<string, MessageEntry> = {
  'skills.create.action': 'مهارة جديدة',
  'skills.create.title': 'مهارة جديدة',
  'skills.create.description': 'إنشاء مهارة جديدة بملف SKILL.md مبدئي قياسي.',
  'skills.create.name': 'اسم المهارة',
  'skills.create.namePlaceholder': 'مثال: code-review',
  'skills.create.descriptionLabel': 'الوصف',
  'skills.create.descriptionPlaceholder':
    'ما تساعد هذه المهارة الوكيل على فعله',
  'skills.create.bodyLabel': 'التعليمات (اختياري)',
  'skills.create.bodyPlaceholder':
    'تعليمات Markdown اختيارية تُضاف بعد بيانات YAML…',
  'skills.create.submit': 'إنشاء المهارة',
  'skills.create.creating': 'جارٍ الإنشاء…',
  'skills.create.succeeded': (v) => `تم إنشاء المهارة "${v?.['name'] ?? ''}".`,
  'skills.create.failed': 'فشل إنشاء المهارة.',
  'skills.create.error.descriptionRequired': 'أدخل وصفًا للمهارة.',
  'skills.create.error.nameTooLong': 'يجب ألا يتجاوز اسم المهارة 256 حرفًا.',
  'skills.create.error.invalidDescription':
    'أدخل وصفًا من 1 إلى 1024 حرفًا دون أحرف تحكم.',
  'skills.create.error.invalidManifest':
    'أدخل تعليمات صالحة للمهارة دون أحرف تحكم أو محتوى ثنائي.',
  'skills.create.error.alreadyExists':
    'توجد مهارة بهذا الاسم بالفعل في النطاق المحدد.',
  'skills.create.error.bodyTooLarge':
    'تتجاوز التعليمات حد حجم المهارة الجديدة: يجب أن يبقى SKILL.md كاملًا مع frontmatter أقل من 1 MiB، مع نحو 1020 KiB للتعليمات.',
  'skills.create.shadowed': (v) =>
    `تم إنشاء المهارة "${v?.['name'] ?? ''}" لكنها مخفية بواسطة مهارة ذات أولوية أعلى تحمل الاسم نفسه.`,
  'skills.files.title': 'الملفات',
  'skills.files.readOnly': 'للقراءة فقط',
  'skills.files.loading': 'جارٍ تحميل الملفات…',
  'skills.files.loadingFile': 'جارٍ تحميل الملف…',
  'skills.files.empty': 'لا توجد ملفات في دليل هذه المهارة.',
  'skills.files.selectPrompt': 'اختر ملفًا لعرض محتواه.',
  'skills.files.newFile': 'ملف جديد',
  'skills.files.newFilePlaceholder': 'مثال: references/guide.md',
  'skills.files.add': 'إضافة',
  'skills.files.save': 'حفظ',
  'skills.files.saving': 'جارٍ الحفظ…',
  'skills.files.saved': 'تم الحفظ',
  'skills.files.discard': 'تجاهل',
  'skills.files.modified': 'غير محفوظ',
  'skills.files.deleteFile': 'حذف الملف',
  'skills.files.deleteConfirmTitle': 'حذف الملف؟',
  'skills.files.deleteConfirmDescription': (v) =>
    `حذف "${v?.['path'] ?? ''}"؟ لا يمكن التراجع عن هذا الإجراء.`,
  'skills.files.binaryNotice': 'لا يمكن تعديل الملفات الثنائية مباشرة.',
  'skills.files.tooLargeNotice':
    'يتجاوز هذا الملف حد المحرر المباشر البالغ 1 MiB.',
  'skills.files.unsavedTitle': 'تجاهل التغييرات غير المحفوظة؟',
  'skills.files.unsavedDescription':
    'لديك تغييرات غير محفوظة في الملف الحالي. المغادرة الآن ستتجاهلها.',
  'skills.files.unsavedDiscard': 'تجاهل التغييرات',
  'skills.files.unsavedStay': 'متابعة التعديل',
  'skills.files.error.loadList': 'فشل تحميل ملفات المهارة.',
  'skills.files.error.loadFile': 'فشل تحميل محتوى الملف.',
  'skills.files.error.save': 'فشل حفظ الملف.',
  'skills.files.error.delete': 'فشل حذف الملف.',
  'skills.files.error.invalidPath':
    'أدخل مسار ملف نسبي دون ".." أو شرطة مائلة في البداية.',
  'skills.files.error.pathExists': 'يوجد ملف بهذا المسار بالفعل.',
  'skills.files.error.readOnly': 'هذه المهارة للقراءة فقط ولا يمكن تعديلها.',
  'skills.refresh.action': 'تحديث من المصدر',
  'skills.refresh.title': 'تحديث المهارة من المصدر',
  'skills.refresh.description':
    'تنزيل أحدث الملفات من مصدر GitHub المسجل. سيتم استبدال الملفات المطابقة وحذف الملفات المحلية غير الموجودة في المصدر.',
  'skills.refresh.sourceLabel': 'المصدر',
  'skills.refresh.lastUpdated': 'آخر تحديث',
  'skills.refresh.unsavedWarning':
    'لديك تعديلات غير محفوظة في المحرر. سيؤدي التحديث إلى استبدال الملفات وحذف الملفات المحلية غير الموجودة في المصدر.',
  'skills.refresh.submit': 'تحديث الآن',
  'skills.refresh.refreshing': 'جارٍ التحديث…',
  'skills.refresh.upToDate': 'محدّث بالفعل. لم تتغير أي ملفات.',
  'skills.refresh.summary': (v) =>
    `تمت إضافة ${v?.['added'] ?? 0}، تحديث ${v?.['updated'] ?? 0}، إزالة ${v?.['removed'] ?? 0}، دون تغيير ${v?.['unchanged'] ?? 0}`,
  'skills.refresh.added': 'مضاف',
  'skills.refresh.updated': 'محدّث',
  'skills.refresh.removed': 'مُزال',
  'skills.refresh.failed': 'فشل تحديث المهارة من المصدر.',
  'skills.refresh.done': 'تم',
};

export const SKILL_EDITOR_MESSAGES_JA: Record<string, MessageEntry> = {
  'skills.create.action': '新しいスキル',
  'skills.create.title': '新しいスキル',
  'skills.create.description':
    '基本的な SKILL.md マニフェストを含む新しいスキルを作成します。',
  'skills.create.name': 'スキル名',
  'skills.create.namePlaceholder': '例: code-review',
  'skills.create.descriptionLabel': '説明',
  'skills.create.descriptionPlaceholder':
    'このスキルでエージェントができること',
  'skills.create.bodyLabel': '手順（任意）',
  'skills.create.bodyPlaceholder':
    'frontmatter の後に追加する Markdown の手順（任意）…',
  'skills.create.submit': 'スキルを作成',
  'skills.create.creating': '作成中…',
  'skills.create.succeeded': (v) =>
    `スキル「${v?.['name'] ?? ''}」を作成しました。`,
  'skills.create.failed': 'スキルの作成に失敗しました。',
  'skills.create.error.descriptionRequired': 'スキルの説明を入力してください。',
  'skills.create.error.nameTooLong':
    'スキル名は 256 文字以内で入力してください。',
  'skills.create.error.invalidDescription':
    '説明は制御文字を含まない 1〜1024 文字で入力してください。',
  'skills.create.error.invalidManifest':
    '制御文字やバイナリ内容を含まない有効なスキル手順を入力してください。',
  'skills.create.error.alreadyExists':
    '選択したスコープに同じ名前のスキルがすでに存在します。',
  'skills.create.error.bodyTooLarge':
    '手順が新しいスキルのサイズ上限を超えています。frontmatter を含む SKILL.md 全体を 1 MiB 未満に収める必要があり、手順に使えるのは約 1020 KiB です。',
  'skills.create.shadowed': (v) =>
    `スキル「${v?.['name'] ?? ''}」を作成しましたが、同じ名前の優先度の高いスキルによって表示されていません。`,
  'skills.files.title': 'ファイル',
  'skills.files.readOnly': '読み取り専用',
  'skills.files.loading': 'ファイルを読み込み中…',
  'skills.files.loadingFile': 'ファイルを読み込み中…',
  'skills.files.empty': 'このスキルディレクトリにファイルはありません。',
  'skills.files.selectPrompt': 'ファイルを選択して内容を表示します。',
  'skills.files.newFile': '新しいファイル',
  'skills.files.newFilePlaceholder': '例: references/guide.md',
  'skills.files.add': '追加',
  'skills.files.save': '保存',
  'skills.files.saving': '保存中…',
  'skills.files.saved': '保存しました',
  'skills.files.discard': '破棄',
  'skills.files.modified': '未保存',
  'skills.files.deleteFile': 'ファイルを削除',
  'skills.files.deleteConfirmTitle': 'ファイルを削除しますか？',
  'skills.files.deleteConfirmDescription': (v) =>
    `「${v?.['path'] ?? ''}」を削除しますか？この操作は元に戻せません。`,
  'skills.files.binaryNotice': 'バイナリファイルはインライン編集できません。',
  'skills.files.tooLargeNotice':
    'このファイルはインラインエディタの上限 1 MiB を超えています。',
  'skills.files.unsavedTitle': '未保存の変更を破棄しますか？',
  'skills.files.unsavedDescription':
    '現在のファイルに未保存の変更があります。このまま移動すると変更は失われます。',
  'skills.files.unsavedDiscard': '変更を破棄',
  'skills.files.unsavedStay': '編集を続ける',
  'skills.files.error.loadList': 'スキルのファイル一覧を読み込めませんでした。',
  'skills.files.error.loadFile': 'ファイルの内容を読み込めませんでした。',
  'skills.files.error.save': 'ファイルを保存できませんでした。',
  'skills.files.error.delete': 'ファイルを削除できませんでした。',
  'skills.files.error.invalidPath':
    '相対ファイルパスを入力してください（「..」や先頭のスラッシュは不可）。',
  'skills.files.error.pathExists': 'このパスのファイルはすでに存在します。',
  'skills.files.error.readOnly':
    'このスキルは読み取り専用のため編集できません。',
  'skills.refresh.action': 'ソースから更新',
  'skills.refresh.title': 'スキルをソースから更新',
  'skills.refresh.description':
    '記録された GitHub ソースから最新のファイルをダウンロードします。一致するファイルは置き換えられ、上流に存在しないローカルファイルは削除されます。',
  'skills.refresh.sourceLabel': 'ソース',
  'skills.refresh.lastUpdated': '最終更新',
  'skills.refresh.unsavedWarning':
    'エディタに未保存の変更があります。更新するとファイルが上書きされ、上流に存在しないローカルファイルは削除されます。',
  'skills.refresh.submit': '今すぐ更新',
  'skills.refresh.refreshing': '更新中…',
  'skills.refresh.upToDate': 'すでに最新です。変更はありません。',
  'skills.refresh.summary': (v) =>
    `追加 ${v?.['added'] ?? 0} 件、更新 ${v?.['updated'] ?? 0} 件、削除 ${v?.['removed'] ?? 0} 件、変更なし ${v?.['unchanged'] ?? 0} 件`,
  'skills.refresh.added': '追加',
  'skills.refresh.updated': '更新',
  'skills.refresh.removed': '削除',
  'skills.refresh.failed': 'ソースからのスキル更新に失敗しました。',
  'skills.refresh.done': '完了',
};
