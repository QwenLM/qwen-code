/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

type MessageEntry =
  | string
  | ((vars?: Record<string, string | number>) => string);

/**
 * Interactive-only strings for the read-only Context Inspector preview dialog.
 * Mapped to `context-inspector-messages.transcript-stub.ts` during
 * `--mode transcript` so exported HTML snapshots incur zero bundle bytes.
 */
export const CONTEXT_INSPECTOR_MESSAGES_EN: Record<string, MessageEntry> = {
  'contextUsage.skillsLoadedGroup': 'Loaded',
  'contextUsage.skillsDescriptionGroup': 'Description only',
  'contextInspector.readOnlyBadge': 'Read-only preview',
  'contextInspector.loading': 'Loading preview…',
  'contextInspector.loadError': 'Could not load preview.',
  'contextInspector.retry': 'Retry',
  'contextInspector.capturedAt': (v) => `Captured at ${v?.['time'] ?? ''}`,
  'contextInspector.copy': 'Copy',
  'contextInspector.copied': 'Copied',
  'contextInspector.truncatedNotice':
    'Preview truncated to keep inspection lightweight.',
  'contextInspector.inspectAction': (v) => `Inspect ${v?.['name'] ?? ''}`,

  'contextInspector.evidence.loaded_snapshot': 'Loaded snapshot',
  'contextInspector.evidence.description_only': 'Description only',
  'contextInspector.evidence.current_source': 'Current source',
  'contextInspector.evidence.declared_schema': 'Declared schema',
  'contextInspector.evidence.injected_catalog': 'Injected catalog',
  'contextInspector.evidence.current_memory_entry': 'Current memory entry',
  'contextInspector.evidence.unavailable': 'Unavailable',

  'contextInspector.skill.tabLoaded': 'Loaded body',
  'contextInspector.skill.tabDescription': 'Description',
  'contextInspector.skill.tabCurrentSource': 'Current source',
  'contextInspector.skill.loadedNote':
    'Exact skill body captured from this session. Edits on disk do not alter this snapshot.',
  'contextInspector.skill.descriptionNote':
    'Model-visible listing description. The full body is not loaded unless invoked.',
  'contextInspector.skill.currentSourceNote':
    'Current on-disk file read now. Not guaranteed to match what was loaded into this session.',
  'contextInspector.skill.currentSourceUnloadedNote':
    'Current on-disk file read now. This skill body has not been loaded into the current session.',
  'contextInspector.skill.driftWarning':
    'The current file on disk differs from the body loaded into this session.',
  'contextInspector.skill.noDescription': 'No description declared.',
  'contextInspector.skill.whenToUse': 'When to use',
  'contextInspector.skill.level': (v) => `Scope: ${v?.['level'] ?? ''}`,
  'contextInspector.skill.bodyTokens': (v) =>
    `~${v?.['tokens'] ?? ''} tokens in session`,

  'contextInspector.tool.description': 'Description',
  'contextInspector.tool.noDescription': 'No description declared.',
  'contextInspector.tool.parameters': 'Parameters',
  'contextInspector.tool.noParameters': 'No parameters declared.',
  'contextInspector.tool.paramName': 'Name',
  'contextInspector.tool.paramType': 'Type',
  'contextInspector.tool.paramRequired': 'Required',
  'contextInspector.tool.paramOptional': 'Optional',
  'contextInspector.tool.paramDefault': (v) => `Default: ${v?.['value'] ?? ''}`,
  'contextInspector.tool.paramEnum': (v) => `Allowed: ${v?.['values'] ?? ''}`,
  'contextInspector.tool.rawSchema': 'Raw JSON Schema',
  'contextInspector.tool.rawSchemaTruncated':
    'Raw JSON Schema exceeded the preview size limit and was omitted.',
  'contextInspector.tool.server': (v) => `Server: ${v?.['server'] ?? ''}`,
  'contextInspector.tool.deferredNote':
    'Registered in this session but not eagerly declared in the active tool list.',

  'contextInspector.memory.title': 'Auto-memory public entries',
  'contextInspector.memory.protectedOmitted':
    'Protected system memory instructions are excluded from this preview.',
  'contextInspector.memory.recallMode': (v) => `Mode: ${v?.['mode'] ?? ''}`,
  'contextInspector.memory.redactedCount': (v) =>
    Number(v?.['count'] ?? 0) === 1
      ? '1 entry hidden because it matched secret patterns.'
      : `${v?.['count'] ?? 0} entries hidden because they matched secret patterns.`,
  'contextInspector.memory.empty':
    'No public auto-memory entries are available for this session.',
  'contextInspector.memory.inCatalog': 'In session catalog',
  'contextInspector.memory.onDiskOnly': 'On disk (on demand)',
  'contextInspector.memory.backToList': 'Back to entries',
  'contextInspector.memory.scope.project': 'Project memory',
  'contextInspector.memory.scope.user': 'User memory',
  'contextInspector.memory.scope.team': 'Team memory',

  'contextInspector.unavailable.untrusted_workspace':
    'Blocked because this workspace is not trusted.',
  'contextInspector.unavailable.protected_instruction':
    'Built-in protected skill instructions are not exposed as raw source files.',
  'contextInspector.unavailable.not_found':
    'Source file or entry was not found.',
  'contextInspector.unavailable.secret_redacted':
    'Content withheld because it matched a secret pattern.',
  'contextInspector.unavailable.command_source_unavailable':
    'No standalone skill source file is associated with this command.',
  'contextInspector.unavailable.outside_allowed_root':
    'Source file could not be verified inside an allowed root.',
  'contextInspector.unavailable.read_error': 'Could not read source file.',
};

export const CONTEXT_INSPECTOR_MESSAGES_ZH: Record<string, MessageEntry> = {
  'contextUsage.skillsLoadedGroup': '已加载',
  'contextUsage.skillsDescriptionGroup': '仅描述',
  'contextInspector.readOnlyBadge': '只读预览',
  'contextInspector.loading': '正在加载预览…',
  'contextInspector.loadError': '无法加载预览内容。',
  'contextInspector.retry': '重试',
  'contextInspector.capturedAt': (v) => `读取于 ${v?.['time'] ?? ''}`,
  'contextInspector.copy': '复制',
  'contextInspector.copied': '已复制',
  'contextInspector.truncatedNotice': '内容较长，预览已按安全上限截断。',
  'contextInspector.inspectAction': (v) => `查看 ${v?.['name'] ?? ''} 详情`,

  'contextInspector.evidence.loaded_snapshot': '会话已加载快照',
  'contextInspector.evidence.description_only': '仅描述',
  'contextInspector.evidence.current_source': '磁盘当前源',
  'contextInspector.evidence.declared_schema': '已声明定义',
  'contextInspector.evidence.injected_catalog': '已注入目录',
  'contextInspector.evidence.current_memory_entry': '当前记忆条目',
  'contextInspector.evidence.unavailable': '不可用',

  'contextInspector.skill.tabLoaded': '已加载正文',
  'contextInspector.skill.tabDescription': '描述',
  'contextInspector.skill.tabCurrentSource': '当前源',
  'contextInspector.skill.loadedNote':
    '当前会话中实际加载的 Skill 正文快照；磁盘后续修改不会改变这份快照。',
  'contextInspector.skill.descriptionNote':
    '模型在列表中看到的公开描述；未调用该 Skill 前不会加载完整正文。',
  'contextInspector.skill.currentSourceNote':
    '此刻从磁盘读取的当前源文件，不保证与会话中已加载的正文一致。',
  'contextInspector.skill.currentSourceUnloadedNote':
    '此刻从磁盘读取的当前源文件；该正文尚未加载到当前会话上下文中。',
  'contextInspector.skill.driftWarning':
    '磁盘上的当前源文件与会话中已加载的正文存在差异。',
  'contextInspector.skill.noDescription': '未声明描述。',
  'contextInspector.skill.whenToUse': '适用场景',
  'contextInspector.skill.level': (v) => `来源：${v?.['level'] ?? ''}`,
  'contextInspector.skill.bodyTokens': (v) =>
    `会话正文约 ${v?.['tokens'] ?? ''} tokens`,

  'contextInspector.tool.description': '说明',
  'contextInspector.tool.noDescription': '未声明工具说明。',
  'contextInspector.tool.parameters': '参数',
  'contextInspector.tool.noParameters': '未声明参数。',
  'contextInspector.tool.paramName': '名称',
  'contextInspector.tool.paramType': '类型',
  'contextInspector.tool.paramRequired': '必填',
  'contextInspector.tool.paramOptional': '可选',
  'contextInspector.tool.paramDefault': (v) => `默认值：${v?.['value'] ?? ''}`,
  'contextInspector.tool.paramEnum': (v) => `可选值：${v?.['values'] ?? ''}`,
  'contextInspector.tool.rawSchema': '原始 JSON Schema',
  'contextInspector.tool.rawSchemaTruncated':
    '原始 JSON Schema 超出预览体积上限，已省略。',
  'contextInspector.tool.server': (v) => `服务：${v?.['server'] ?? ''}`,
  'contextInspector.tool.deferredNote':
    '已在会话注册，但未预加载到当前活跃工具声明中。',

  'contextInspector.memory.title': '自动记忆公开条目',
  'contextInspector.memory.protectedOmitted':
    '受保护的系统自动记忆规则指令已从此预览中排除。',
  'contextInspector.memory.recallMode': (v) => `模式：${v?.['mode'] ?? ''}`,
  'contextInspector.memory.redactedCount': (v) =>
    `已隐藏 ${v?.['count'] ?? 0} 条命中敏感信息规则的条目。`,
  'contextInspector.memory.empty': '当前会话没有可预览的自动记忆公开条目。',
  'contextInspector.memory.inCatalog': '已在会话目录中',
  'contextInspector.memory.onDiskOnly': '磁盘条目（按需召回）',
  'contextInspector.memory.backToList': '返回条目列表',
  'contextInspector.memory.scope.project': '项目记忆',
  'contextInspector.memory.scope.user': '用户记忆',
  'contextInspector.memory.scope.team': '团队记忆',

  'contextInspector.unavailable.untrusted_workspace':
    '当前工作区未受信任，已禁止读取该来源。',
  'contextInspector.unavailable.protected_instruction':
    '内置受保护 Skill 指令不作为原始源文件暴露。',
  'contextInspector.unavailable.not_found': '未找到对应的源文件或条目。',
  'contextInspector.unavailable.secret_redacted':
    '内容命中敏感凭据规则，已屏蔽展示。',
  'contextInspector.unavailable.command_source_unavailable':
    '该命令没有对应的独立 Skill 源文件。',
  'contextInspector.unavailable.outside_allowed_root':
    '无法确认该文件位于允许的安全根目录内。',
  'contextInspector.unavailable.read_error': '无法读取该源文件。',
};

export const CONTEXT_INSPECTOR_MESSAGES_ZH_TW: Record<string, MessageEntry> = {
  'contextUsage.skillsLoadedGroup': '已載入',
  'contextUsage.skillsDescriptionGroup': '僅描述',
  'contextInspector.readOnlyBadge': '唯讀預覽',
  'contextInspector.loading': '正在載入預覽…',
  'contextInspector.loadError': '無法載入預覽內容。',
  'contextInspector.retry': '重試',
  'contextInspector.capturedAt': (v) => `讀取於 ${v?.['time'] ?? ''}`,
  'contextInspector.copy': '複製',
  'contextInspector.copied': '已複製',
  'contextInspector.truncatedNotice': '內容較長，預覽已依安全上限截斷。',
  'contextInspector.inspectAction': (v) => `檢視 ${v?.['name'] ?? ''} 詳情`,

  'contextInspector.evidence.loaded_snapshot': '工作階段已載入快照',
  'contextInspector.evidence.description_only': '僅描述',
  'contextInspector.evidence.current_source': '磁碟目前來源',
  'contextInspector.evidence.declared_schema': '已宣告定義',
  'contextInspector.evidence.injected_catalog': '已注入目錄',
  'contextInspector.evidence.current_memory_entry': '目前記憶條目',
  'contextInspector.evidence.unavailable': '不可用',

  'contextInspector.skill.tabLoaded': '已載入正文',
  'contextInspector.skill.tabDescription': '描述',
  'contextInspector.skill.tabCurrentSource': '目前來源',
  'contextInspector.skill.loadedNote':
    '目前工作階段實際載入的 Skill 正文快照；磁碟後續變更不會改變這份快照。',
  'contextInspector.skill.descriptionNote':
    '模型於清單中看到的公開描述；在呼叫該 Skill 前不會載入完整正文。',
  'contextInspector.skill.currentSourceNote':
    '此刻自磁碟讀取的目前來源檔案，不保證與工作階段已載入的正文一致。',
  'contextInspector.skill.currentSourceUnloadedNote':
    '此刻自磁碟讀取的目前來源檔案；該正文尚未載入目前工作階段上下文。',
  'contextInspector.skill.driftWarning':
    '磁碟上的目前來源檔案與工作階段已載入的正文存在差異。',
  'contextInspector.skill.noDescription': '未宣告描述。',
  'contextInspector.skill.whenToUse': '適用情境',
  'contextInspector.skill.level': (v) => `來源：${v?.['level'] ?? ''}`,
  'contextInspector.skill.bodyTokens': (v) =>
    `工作階段正文約 ${v?.['tokens'] ?? ''} tokens`,

  'contextInspector.tool.description': '說明',
  'contextInspector.tool.noDescription': '未宣告工具說明。',
  'contextInspector.tool.parameters': '參數',
  'contextInspector.tool.noParameters': '未宣告參數。',
  'contextInspector.tool.paramName': '名稱',
  'contextInspector.tool.paramType': '型別',
  'contextInspector.tool.paramRequired': '必填',
  'contextInspector.tool.paramOptional': '選填',
  'contextInspector.tool.paramDefault': (v) => `預設值：${v?.['value'] ?? ''}`,
  'contextInspector.tool.paramEnum': (v) => `可用值：${v?.['values'] ?? ''}`,
  'contextInspector.tool.rawSchema': '原始 JSON Schema',
  'contextInspector.tool.rawSchemaTruncated':
    '原始 JSON Schema 超出預覽大小上限，已省略。',
  'contextInspector.tool.server': (v) => `伺服器：${v?.['server'] ?? ''}`,
  'contextInspector.tool.deferredNote':
    '已於工作階段註冊，但未預先載入目前活躍工具宣告中。',

  'contextInspector.memory.title': '自動記憶公開條目',
  'contextInspector.memory.protectedOmitted':
    '受保護的系統自動記憶規則指令已自此預覽中排除。',
  'contextInspector.memory.recallMode': (v) => `模式：${v?.['mode'] ?? ''}`,
  'contextInspector.memory.redactedCount': (v) =>
    `已隱藏 ${v?.['count'] ?? 0} 筆符合敏感資訊規則的條目。`,
  'contextInspector.memory.empty': '目前工作階段沒有可預覽的自動記憶公開條目。',
  'contextInspector.memory.inCatalog': '已於工作階段目錄中',
  'contextInspector.memory.onDiskOnly': '磁碟條目（按需召回）',
  'contextInspector.memory.backToList': '返回條目清單',
  'contextInspector.memory.scope.project': '專案記憶',
  'contextInspector.memory.scope.user': '使用者記憶',
  'contextInspector.memory.scope.team': '團隊記憶',

  'contextInspector.unavailable.untrusted_workspace':
    '目前工作區未受信任，已禁止讀取該來源。',
  'contextInspector.unavailable.protected_instruction':
    '內建受保護 Skill 指令不作為原始來源檔案公開。',
  'contextInspector.unavailable.not_found': '找不到對應的來源檔案或條目。',
  'contextInspector.unavailable.secret_redacted':
    '內容符合敏感憑證規則，已遮蔽顯示。',
  'contextInspector.unavailable.command_source_unavailable':
    '此命令沒有對應的獨立 Skill 來源檔案。',
  'contextInspector.unavailable.outside_allowed_root':
    '無法確認該檔案位於允許的安全根目錄內。',
  'contextInspector.unavailable.read_error': '無法讀取該來源檔案。',
};

export const CONTEXT_INSPECTOR_MESSAGES_RU: Record<string, MessageEntry> = {
  'contextUsage.skillsLoadedGroup': 'Загруженные',
  'contextUsage.skillsDescriptionGroup': 'Только описание',
  'contextInspector.readOnlyBadge': 'Только чтение',
  'contextInspector.loading': 'Загрузка предпросмотра…',
  'contextInspector.loadError': 'Не удалось загрузить предпросмотр.',
  'contextInspector.retry': 'Повторить',
  'contextInspector.capturedAt': (v) => `Снято в ${v?.['time'] ?? ''}`,
  'contextInspector.copy': 'Копировать',
  'contextInspector.copied': 'Скопировано',
  'contextInspector.truncatedNotice':
    'Предпросмотр усечён до безопасного лимита размера.',
  'contextInspector.inspectAction': (v) => `Просмотреть ${v?.['name'] ?? ''}`,

  'contextInspector.evidence.loaded_snapshot': 'Загруженный снимок',
  'contextInspector.evidence.description_only': 'Только описание',
  'contextInspector.evidence.current_source': 'Текущий файл',
  'contextInspector.evidence.declared_schema': 'Объявленная схема',
  'contextInspector.evidence.injected_catalog': 'Внедрённый каталог',
  'contextInspector.evidence.current_memory_entry': 'Текущая запись памяти',
  'contextInspector.evidence.unavailable': 'Недоступно',

  'contextInspector.skill.tabLoaded': 'Загруженный текст',
  'contextInspector.skill.tabDescription': 'Описание',
  'contextInspector.skill.tabCurrentSource': 'Текущий источник',
  'contextInspector.skill.loadedNote':
    'Точный текст навыка, загруженный в эту сессию. Изменения на диске не меняют снимок.',
  'contextInspector.skill.descriptionNote':
    'Описание, видимое модели в списке. Полный текст не загружается без вызова.',
  'contextInspector.skill.currentSourceNote':
    'Файл, прочитанный с диска сейчас. Не гарантируется совпадение с загруженной версией.',
  'contextInspector.skill.currentSourceUnloadedNote':
    'Файл, прочитанный с диска сейчас. Этот навык не загружен в текущую сессию.',
  'contextInspector.skill.driftWarning':
    'Текущий файл на диске отличается от версии, загруженной в эту сессию.',
  'contextInspector.skill.noDescription': 'Описание не указано.',
  'contextInspector.skill.whenToUse': 'Когда использовать',
  'contextInspector.skill.level': (v) => `Область: ${v?.['level'] ?? ''}`,
  'contextInspector.skill.bodyTokens': (v) =>
    `~${v?.['tokens'] ?? ''} токенов в сессии`,

  'contextInspector.tool.description': 'Описание',
  'contextInspector.tool.noDescription': 'Описание инструмента отсутствует.',
  'contextInspector.tool.parameters': 'Параметры',
  'contextInspector.tool.noParameters': 'Параметры не объявлены.',
  'contextInspector.tool.paramName': 'Имя',
  'contextInspector.tool.paramType': 'Тип',
  'contextInspector.tool.paramRequired': 'Обязательный',
  'contextInspector.tool.paramOptional': 'Необязательный',
  'contextInspector.tool.paramDefault': (v) =>
    `По умолчанию: ${v?.['value'] ?? ''}`,
  'contextInspector.tool.paramEnum': (v) => `Допустимо: ${v?.['values'] ?? ''}`,
  'contextInspector.tool.rawSchema': 'Исходная JSON Schema',
  'contextInspector.tool.rawSchemaTruncated':
    'Исходная JSON Schema превысила лимит предпросмотра и была скрыта.',
  'contextInspector.tool.server': (v) => `Сервер: ${v?.['server'] ?? ''}`,
  'contextInspector.tool.deferredNote':
    'Зарегистрирован в сессии, но не объявлен в активном списке инструментов.',

  'contextInspector.memory.title': 'Публичные записи автопамяти',
  'contextInspector.memory.protectedOmitted':
    'Защищённые системные инструкции автопамяти исключены из предпросмотра.',
  'contextInspector.memory.recallMode': (v) => `Режим: ${v?.['mode'] ?? ''}`,
  'contextInspector.memory.redactedCount': (v) =>
    `Скрыто записей из-за обнаружения секретов: ${v?.['count'] ?? 0}.`,
  'contextInspector.memory.empty':
    'В этой сессии нет доступных публичных записей автопамяти.',
  'contextInspector.memory.inCatalog': 'В каталоге сессии',
  'contextInspector.memory.onDiskOnly': 'На диске (по запросу)',
  'contextInspector.memory.backToList': 'Назад к списку',
  'contextInspector.memory.scope.project': 'Память проекта',
  'contextInspector.memory.scope.user': 'Память пользователя',
  'contextInspector.memory.scope.team': 'Память команды',

  'contextInspector.unavailable.untrusted_workspace':
    'Доступ заблокирован: рабочая область не является доверенной.',
  'contextInspector.unavailable.protected_instruction':
    'Встроенные защищённые инструкции навыка не раскрываются как исходный файл.',
  'contextInspector.unavailable.not_found': 'Файл или запись не найдены.',
  'contextInspector.unavailable.secret_redacted':
    'Содержимое скрыто: обнаружены признаки секретных данных.',
  'contextInspector.unavailable.command_source_unavailable':
    'Для этой команды нет отдельного исходного файла навыка.',
  'contextInspector.unavailable.outside_allowed_root':
    'Файл находится за пределами разрешённого корня.',
  'contextInspector.unavailable.read_error': 'Не удалось прочитать файл.',
};

export const CONTEXT_INSPECTOR_MESSAGES_AR: Record<string, MessageEntry> = {
  'contextUsage.skillsLoadedGroup': 'محمّلة',
  'contextUsage.skillsDescriptionGroup': 'الوصف فقط',
  'contextInspector.readOnlyBadge': 'معاينة للقراءة فقط',
  'contextInspector.loading': 'جارٍ تحميل المعاينة…',
  'contextInspector.loadError': 'تعذّر تحميل المعاينة.',
  'contextInspector.retry': 'إعادة المحاولة',
  'contextInspector.capturedAt': (v) => `التُقطت في ${v?.['time'] ?? ''}`,
  'contextInspector.copy': 'نسخ',
  'contextInspector.copied': 'تم النسخ',
  'contextInspector.truncatedNotice':
    'تم اقتطاع المعاينة التزاماً بالحد الآمن للحجم.',
  'contextInspector.inspectAction': (v) => `فحص ${v?.['name'] ?? ''}`,

  'contextInspector.evidence.loaded_snapshot': 'لقطة محمّلة في الجلسة',
  'contextInspector.evidence.description_only': 'الوصف فقط',
  'contextInspector.evidence.current_source': 'المصدر الحالي على القرص',
  'contextInspector.evidence.declared_schema': 'المخطط المعلَن',
  'contextInspector.evidence.injected_catalog': 'الفهرس المحقون',
  'contextInspector.evidence.current_memory_entry': 'عنصر الذاكرة الحالي',
  'contextInspector.evidence.unavailable': 'غير متاح',

  'contextInspector.skill.tabLoaded': 'المحتوى المحمّل',
  'contextInspector.skill.tabDescription': 'الوصف',
  'contextInspector.skill.tabCurrentSource': 'المصدر الحالي',
  'contextInspector.skill.loadedNote':
    'المحتوى الفعلي المحمّل للمهارة في هذه الجلسة. لا تغيّر تعديلات القرص هذه اللقطة.',
  'contextInspector.skill.descriptionNote':
    'الوصف الظاهر للنموذج في القائمة. لا يُحمّل المحتوى الكامل إلا عند الاستدعاء.',
  'contextInspector.skill.currentSourceNote':
    'الملف المقروء من القرص الآن؛ لا يُضمن تطابقه مع ما حُمّل في الجلسة.',
  'contextInspector.skill.currentSourceUnloadedNote':
    'الملف المقروء من القرص الآن؛ لم يُحمّل محتوى هذه المهارة في الجلسة الحالية.',
  'contextInspector.skill.driftWarning':
    'يختلف الملف الحالي على القرص عن المحتوى المحمّل في هذه الجلسة.',
  'contextInspector.skill.noDescription': 'لا يوجد وصف معلَن.',
  'contextInspector.skill.whenToUse': 'متى تُستخدم',
  'contextInspector.skill.level': (v) => `النطاق: ${v?.['level'] ?? ''}`,
  'contextInspector.skill.bodyTokens': (v) =>
    `نحو ${v?.['tokens'] ?? ''} رمز في الجلسة`,

  'contextInspector.tool.description': 'الوصف',
  'contextInspector.tool.noDescription': 'لا يوجد وصف معلَن للأداة.',
  'contextInspector.tool.parameters': 'المعاملات',
  'contextInspector.tool.noParameters': 'لا توجد معاملات معلَنة.',
  'contextInspector.tool.paramName': 'الاسم',
  'contextInspector.tool.paramType': 'النوع',
  'contextInspector.tool.paramRequired': 'مطلوب',
  'contextInspector.tool.paramOptional': 'اختياري',
  'contextInspector.tool.paramDefault': (v) =>
    `القيمة الافتراضية: ${v?.['value'] ?? ''}`,
  'contextInspector.tool.paramEnum': (v) =>
    `القيم المسموحة: ${v?.['values'] ?? ''}`,
  'contextInspector.tool.rawSchema': 'مخطط JSON الخام',
  'contextInspector.tool.rawSchemaTruncated':
    'تجاوز مخطط JSON الخام حد حجم المعاينة وتم إخفاؤه.',
  'contextInspector.tool.server': (v) => `الخادم: ${v?.['server'] ?? ''}`,
  'contextInspector.tool.deferredNote':
    'الأداة مسجّلة في الجلسة لكنها غير معلَنة مسبقاً في القائمة النشطة.',

  'contextInspector.memory.title': 'عناصر الذاكرة التلقائية العامة',
  'contextInspector.memory.protectedOmitted':
    'تم استبعاد تعليمات النظام المحمية للذاكرة التلقائية من هذه المعاينة.',
  'contextInspector.memory.recallMode': (v) => `الوضع: ${v?.['mode'] ?? ''}`,
  'contextInspector.memory.redactedCount': (v) =>
    `تم إخفاء ${v?.['count'] ?? 0} عنصر لمطابقتها أنماط بيانات سرّية.`,
  'contextInspector.memory.empty':
    'لا توجد عناصر ذاكرة تلقائية عامة متاحة لهذه الجلسة.',
  'contextInspector.memory.inCatalog': 'ضمن فهرس الجلسة',
  'contextInspector.memory.onDiskOnly': 'على القرص (عند الطلب)',
  'contextInspector.memory.backToList': 'العودة إلى القائمة',
  'contextInspector.memory.scope.project': 'ذاكرة المشروع',
  'contextInspector.memory.scope.user': 'ذاكرة المستخدم',
  'contextInspector.memory.scope.team': 'ذاكرة الفريق',

  'contextInspector.unavailable.untrusted_workspace':
    'تم الحظر لأن مساحة العمل غير موثوقة.',
  'contextInspector.unavailable.protected_instruction':
    'لا تُعرَض تعليمات المهارات المدمجة المحمية كملف مصدر خام.',
  'contextInspector.unavailable.not_found': 'تعذّر العثور على الملف أو العنصر.',
  'contextInspector.unavailable.secret_redacted':
    'تم حجب المحتوى لمطابقته نمطاً لبيانات سرّية.',
  'contextInspector.unavailable.command_source_unavailable':
    'لا يرتبط هذا الأمر بملف مصدر مهارة مستقل.',
  'contextInspector.unavailable.outside_allowed_root':
    'تعذّر التحقق من وجود الملف داخل جذر مسموح به.',
  'contextInspector.unavailable.read_error': 'تعذّرت قراءة ملف المصدر.',
};
