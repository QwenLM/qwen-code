type ManagedMcpMessage =
  | string
  | ((vars?: Record<string, string | number>) => string);

export const MANAGED_MCP_MESSAGES_EN: Record<string, ManagedMcpMessage> = {
  'managed.mcp.manage': 'Manage MCP',
  'managed.mcp.selectSession':
    'Select a Managed Session to manage its MCP servers.',
  'managed.mcp.workspaceUnavailable':
    'The selected Session Workspace is unavailable.',
  'managed.mcp.unsupported': 'MCP management is unavailable for this Session.',
  'managed.mcp.sessionRevision': (v) =>
    `Session ${v?.sessionId} · settings revision ${v?.revision}`,
  'managed.mcp.sessionSettings':
    'Changes apply to this Session. Its original Agent definition stays fixed.',
  'managed.mcp.publishedOnly':
    'Choose an exact definition published for this Runtime and Workspace.',
  'managed.mcp.definition': 'Published definition',
  'managed.mcp.noPublished':
    'No published definitions are available for this selection.',
  'managed.mcp.apply': 'Apply',
  'managed.mcp.action.add': 'Add server',
  'managed.mcp.action.edit': 'Change definition',
  'managed.mcp.action.remove': 'Remove',
  'managed.mcp.action.enable': 'Enable',
  'managed.mcp.action.disable': 'Disable',
  'managed.mcp.action.reload': 'Reload',
  'managed.mcp.action.restart': 'Restart',
  'managed.mcp.state.enabled': 'Configured',
  'managed.mcp.state.disabled': 'Disabled',
  'managed.mcp.state.removed': 'Removed',
  'managed.mcp.drained': 'Drained',
  'managed.mcp.operation.pending': 'Pending',
  'managed.mcp.operation.settled': 'Completed',
  'managed.mcp.operation.failed': 'Failed',
  'managed.mcp.operation.recovery_required': 'Recovery required',
  'managed.mcp.unconfirmed':
    'The original command still needs confirmation. Check it before starting another change.',
  'managed.mcp.checkOperation': 'Check original command',
  'managed.mcp.retryCommand': 'Retry original command',
  'managed.mcp.metadataOnly':
    'Catalog metadata is a saved snapshot. Resource bodies and prompt expansion are unavailable here.',
  'managed.mcp.noCatalog': 'No catalog has been published for this server.',
  'managed.mcp.empty': 'No MCP servers are configured for this Session.',
};
export const MANAGED_MCP_MESSAGES_JA: Record<string, ManagedMcpMessage> = {
  'managed.mcp.manage': 'MCP を管理',
  'managed.mcp.selectSession':
    'マネージドセッションを選択して、その MCP サーバーを管理します。',
  'managed.mcp.workspaceUnavailable':
    '選択した Session Workspace は利用できません。',
  'managed.mcp.unsupported': 'このセッションでは MCP 管理を利用できません。',
  'managed.mcp.sessionRevision': (v) =>
    `セッション ${v?.sessionId} · 設定リビジョン ${v?.revision}`,
  'managed.mcp.sessionSettings':
    '変更はこのセッションに適用されます。元のエージェント定義はそのまま固定されます。',
  'managed.mcp.publishedOnly':
    'このランタイムとワークスペース向けに公開されている正確な定義を選択してください。',
  'managed.mcp.definition': '公開済みの定義',
  'managed.mcp.noPublished': 'この選択では公開済みの定義を利用できません。',
  'managed.mcp.apply': '適用',
  'managed.mcp.action.add': 'サーバーを追加',
  'managed.mcp.action.edit': '定義を変更',
  'managed.mcp.action.remove': '削除',
  'managed.mcp.action.enable': '有効化',
  'managed.mcp.action.disable': '無効化',
  'managed.mcp.action.reload': '再読み込み',
  'managed.mcp.action.restart': '再起動',
  'managed.mcp.state.enabled': '設定済み',
  'managed.mcp.state.disabled': '無効',
  'managed.mcp.state.removed': '削除済み',
  'managed.mcp.drained': 'ドレイン済み',
  'managed.mcp.operation.pending': '保留中',
  'managed.mcp.operation.settled': '完了済み',
  'managed.mcp.operation.failed': '失敗',
  'managed.mcp.operation.recovery_required': '復旧が必要です',
  'managed.mcp.unconfirmed':
    '元のコマンドはまだ確認が必要です。別の変更を始める前に確認してください。',
  'managed.mcp.checkOperation': '元のコマンドを確認',
  'managed.mcp.retryCommand': '元のコマンドを再試行',
  'managed.mcp.metadataOnly':
    'カタログのメタデータは保存されたスナップショットです。ここではリソース本体とプロンプトの展開は利用できません。',
  'managed.mcp.noCatalog': 'このサーバーには公開されたカタログがありません。',
  'managed.mcp.empty': 'このセッションには MCP サーバーが設定されていません。',
};

export const MANAGED_MCP_MESSAGES_ZH: Record<string, ManagedMcpMessage> = {
  'managed.mcp.manage': '管理 MCP',
  'managed.mcp.selectSession': '请选择一个 Managed 会话以管理它的 MCP 服务。',
  'managed.mcp.workspaceUnavailable': '所选会话的工作区暂不可用。',
  'managed.mcp.unsupported': '当前会话不支持 MCP 管理。',
  'managed.mcp.sessionRevision': (v) =>
    `会话 ${v?.sessionId} · 设置修订 ${v?.revision}`,
  'managed.mcp.sessionSettings':
    '修改仅用于当前会话，原始 Agent 定义保持固定。',
  'managed.mcp.publishedOnly': '选择已为当前 Runtime 和工作区发布的确切定义。',
  'managed.mcp.definition': '已发布定义',
  'managed.mcp.noPublished': '当前选择没有可用的已发布定义。',
  'managed.mcp.apply': '应用',
  'managed.mcp.action.add': '添加服务',
  'managed.mcp.action.edit': '更换定义',
  'managed.mcp.action.remove': '移除',
  'managed.mcp.action.enable': '启用',
  'managed.mcp.action.disable': '禁用',
  'managed.mcp.action.reload': '重新加载',
  'managed.mcp.action.restart': '重启',
  'managed.mcp.state.enabled': '已配置',
  'managed.mcp.state.disabled': '已禁用',
  'managed.mcp.state.removed': '已移除',
  'managed.mcp.drained': '已排空',
  'managed.mcp.operation.pending': '待确认',
  'managed.mcp.operation.settled': '已完成',
  'managed.mcp.operation.failed': '失败',
  'managed.mcp.operation.recovery_required': '需要恢复',
  'managed.mcp.unconfirmed': '原命令仍需确认，请先查询该命令，再开始其他修改。',
  'managed.mcp.checkOperation': '查询原命令',
  'managed.mcp.retryCommand': '重试原命令',
  'managed.mcp.metadataOnly':
    '目录元数据为已保存快照，此处不读取资源正文或展开提示。',
  'managed.mcp.noCatalog': '此服务尚未发布目录。',
  'managed.mcp.empty': '当前会话尚未配置 MCP 服务。',
};

export const MANAGED_MCP_MESSAGES_RU: Record<string, ManagedMcpMessage> = {
  'managed.mcp.manage': 'Управление MCP',
  'managed.mcp.selectSession':
    'Выберите Managed-сессию, чтобы управлять её MCP-серверами.',
  'managed.mcp.workspaceUnavailable': 'Workspace выбранной сессии недоступен.',
  'managed.mcp.unsupported': 'Управление MCP для этой сессии недоступно.',
  'managed.mcp.sessionRevision': (v) =>
    `Сессия ${v?.sessionId} · редакция настроек ${v?.revision}`,
  'managed.mcp.sessionSettings':
    'Изменения применяются к этой сессии. Исходное определение Agent остаётся неизменным.',
  'managed.mcp.publishedOnly':
    'Выберите точное определение, опубликованное для этого Runtime и Workspace.',
  'managed.mcp.definition': 'Опубликованное определение',
  'managed.mcp.noPublished':
    'Для этого выбора нет доступных опубликованных определений.',
  'managed.mcp.apply': 'Применить',
  'managed.mcp.action.add': 'Добавить сервер',
  'managed.mcp.action.edit': 'Сменить определение',
  'managed.mcp.action.remove': 'Удалить',
  'managed.mcp.action.enable': 'Включить',
  'managed.mcp.action.disable': 'Отключить',
  'managed.mcp.action.reload': 'Перезагрузить',
  'managed.mcp.action.restart': 'Перезапустить',
  'managed.mcp.state.enabled': 'Настроено',
  'managed.mcp.state.disabled': 'Отключено',
  'managed.mcp.state.removed': 'Удалено',
  'managed.mcp.drained': 'Освобождено',
  'managed.mcp.operation.pending': 'Ожидает',
  'managed.mcp.operation.settled': 'Завершено',
  'managed.mcp.operation.failed': 'Ошибка',
  'managed.mcp.operation.recovery_required': 'Требуется восстановление',
  'managed.mcp.unconfirmed':
    'Исходная команда всё ещё требует подтверждения. Проверьте её, прежде чем начинать другое изменение.',
  'managed.mcp.checkOperation': 'Проверить исходную команду',
  'managed.mcp.retryCommand': 'Повторить исходную команду',
  'managed.mcp.metadataOnly':
    'Метаданные каталога — сохранённый снимок. Тела ресурсов и раскрытие подсказок здесь недоступны.',
  'managed.mcp.noCatalog': 'Для этого сервера каталог не опубликован.',
  'managed.mcp.empty': 'Для этой сессии MCP-серверы не настроены.',
};

export const MANAGED_MCP_MESSAGES_AR: Record<string, ManagedMcpMessage> = {
  'managed.mcp.manage': 'إدارة MCP',
  'managed.mcp.selectSession': 'اختر جلسة Managed لإدارة خوادم MCP الخاصة بها.',
  'managed.mcp.workspaceUnavailable': 'مساحة عمل الجلسة المحددة غير متوفرة.',
  'managed.mcp.unsupported': 'إدارة MCP غير متوفرة لهذه الجلسة.',
  'managed.mcp.sessionRevision': (v) =>
    `الجلسة ${v?.sessionId} · مراجعة الإعدادات ${v?.revision}`,
  'managed.mcp.sessionSettings':
    'تسري التغييرات على هذه الجلسة. ويبقى تعريف الوكيل الأصلي ثابتاً.',
  'managed.mcp.publishedOnly':
    'اختر تعريفاً دقيقاً منشوراً لبيئة التشغيل ومساحة العمل هذه.',
  'managed.mcp.definition': 'التعريف المنشور',
  'managed.mcp.noPublished': 'لا توجد تعريفات منشورة متاحة لهذا الاختيار.',
  'managed.mcp.apply': 'تطبيق',
  'managed.mcp.action.add': 'إضافة خادم',
  'managed.mcp.action.edit': 'تغيير التعريف',
  'managed.mcp.action.remove': 'إزالة',
  'managed.mcp.action.enable': 'تفعيل',
  'managed.mcp.action.disable': 'تعطيل',
  'managed.mcp.action.reload': 'إعادة التحميل',
  'managed.mcp.action.restart': 'إعادة التشغيل',
  'managed.mcp.state.enabled': 'مهيأ',
  'managed.mcp.state.disabled': 'معطّل',
  'managed.mcp.state.removed': 'مُزال',
  'managed.mcp.drained': 'تم التفريغ',
  'managed.mcp.operation.pending': 'قيد الانتظار',
  'managed.mcp.operation.settled': 'مكتمل',
  'managed.mcp.operation.failed': 'فشل',
  'managed.mcp.operation.recovery_required': 'مطلوب استرداد',
  'managed.mcp.unconfirmed':
    'لا يزال الأمر الأصلي بحاجة إلى تأكيد. افحصه قبل بدء تغيير آخر.',
  'managed.mcp.checkOperation': 'التحقق من الأمر الأصلي',
  'managed.mcp.retryCommand': 'إعادة محاولة الأمر الأصلي',
  'managed.mcp.metadataOnly':
    'البيانات الوصفية للكتالوج لقطة محفوظة. نصوص الموارد وتوسيع الموجهات غير متاحة هنا.',
  'managed.mcp.noCatalog': 'لم يُنشر كتالوج لهذا الخادم.',
  'managed.mcp.empty': 'لم يتم تهيئة خوادم MCP لهذه الجلسة.',
};
