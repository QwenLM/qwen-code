/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

type MessageEntry =
  | string
  | ((vars?: Record<string, string | number>) => string);

export const CONTEXT_COMPOSITION_MESSAGES_EN: Record<string, MessageEntry> = {
  'contextComposition.title': 'Context composition',
  'contextComposition.collapsedHint':
    'Inspect prompt layers, startup context, compression & turns',
  'contextComposition.loading': 'Loading active context composition…',
  'contextComposition.error': 'Could not load context composition.',
  'contextComposition.retry': 'Retry',
  'contextComposition.unavailable':
    'Context composition inspection is unavailable for this session.',
  'contextComposition.activeContextNote':
    'Active context window only — not cumulative session spend.',
  'contextComposition.lastReported': (v) =>
    `Last request: ${v?.['tokens'] ?? '0'} reported`,
  'contextComposition.redactionNotice': (v) =>
    `${v?.['internal'] ?? 0} internal layer(s) withheld · ${v?.['thoughts'] ?? 0} hidden reasoning block(s) omitted · ${v?.['secrets'] ?? 0} secret(s) redacted`,
  'contextComposition.badge.actual': 'Reported',
  'contextComposition.badge.estimated': 'Estimated',
  'contextComposition.badge.compressed': 'Compressed',
  'contextComposition.badge.unavailable': 'Unavailable',
  'contextComposition.badge.metadataOnly': 'Metadata only',
  'contextComposition.badge.userVisible': 'Visible',
  'contextComposition.searchLabel': 'Search visible context composition',
  'contextComposition.searchPlaceholder':
    'Search prompt layers, startup, summary, turns…',
  'contextComposition.searchClear': 'Clear search',
  'contextComposition.searchMatches': (v) =>
    `${v?.['count'] ?? 0} matching item(s)`,
  'contextComposition.searchEmpty':
    'No matches in user-visible context content. Internal instructions and hidden reasoning are excluded.',
  'contextComposition.section.systemPrompt': 'System prompt layers',
  'contextComposition.section.startupContext': 'Startup context',
  'contextComposition.section.compression': 'Compression summary',
  'contextComposition.section.turns': 'Active message turns',
  'contextComposition.tier.stable': 'Stable prefix',
  'contextComposition.tier.context': 'Context layer',
  'contextComposition.tier.volatile': 'Volatile tail',
  'contextComposition.layer.builtinSystem': 'Built-in system prompt',
  'contextComposition.layer.customSystem': 'Custom system prompt',
  'contextComposition.layer.outputStyle': (v) =>
    `Output style: ${v?.['name'] ?? ''}`,
  'contextComposition.layer.mediaGuidance': 'Media guidance',
  'contextComposition.layer.instructionFiles': (v) =>
    `Instruction files (${v?.['count'] ?? 0})`,
  'contextComposition.layer.appendSystem': 'Appended system instructions',
  'contextComposition.layer.autoMemory': 'Auto-memory prompt layer',
  'contextComposition.layer.internalWithheld':
    'Host-managed internal instructions are not displayed.',
  'contextComposition.layer.sandboxFlag': 'Sandbox active',
  'contextComposition.startup.empty': 'No startup context in active history.',
  'contextComposition.startup.skipped': 'Startup context skipped for session.',
  'contextComposition.startup.environment': 'Environment context',
  'contextComposition.startup.gitSnapshot': 'Git snapshot',
  'contextComposition.startup.dateReminder': 'Date context',
  'contextComposition.startup.mcpInstructions': 'MCP server instructions',
  'contextComposition.startup.deferredTools': 'Deferred tools index',
  'contextComposition.startup.unknownPrelude': 'Host startup context',
  'contextComposition.startup.mcpServers': (v) =>
    `Servers: ${v?.['names'] ?? ''}`,
  'contextComposition.startup.deferredToolsCount': (v) =>
    `${v?.['count'] ?? 0} deferred tool(s) indexed`,
  'contextComposition.compression.notCompressed':
    'Active history has not been compressed.',
  'contextComposition.compression.summaryTokens': (v) =>
    `Summary: ~${v?.['tokens'] ?? '0'} tokens`,
  'contextComposition.compression.attachmentsTokens': (v) =>
    `Restored context: ${v?.['count'] ?? 0} block(s) (~${v?.['tokens'] ?? '0'})`,
  'contextComposition.compression.retainedTail':
    'Recent uncompressed turns retained after summary',
  'contextComposition.compression.reduction': (v) =>
    `Last compaction: ${v?.['before'] ?? '0'} → ${v?.['after'] ?? '0'}`,
  'contextComposition.compression.count': (v) =>
    `${v?.['count'] ?? 0} compaction(s) in session`,
  'contextComposition.compression.analysisExcluded':
    'Internal compaction scratchpad (<analysis>) is excluded.',
  'contextComposition.compression.noVisibleSummary':
    'Compression is active, but no user-visible summary text is available.',
  'contextComposition.turns.empty': 'No active conversation turns yet.',
  'contextComposition.turns.count': (v) => `${v?.['count'] ?? 0} turn(s)`,
  'contextComposition.turns.truncatedNotice': (v) =>
    `Showing latest ${v?.['shown'] ?? 0} of ${v?.['total'] ?? 0} active turns (${v?.['omitted'] ?? 0} earlier omitted).`,
  'contextComposition.turns.turnLabel': (v) => `Turn #${v?.['num'] ?? 0}`,
  'contextComposition.turns.breakdown': (v) =>
    `User ${v?.['user'] ?? '0'} · Assistant ${v?.['assistant'] ?? '0'} · Tools ${v?.['tools'] ?? '0'}`,
  'contextComposition.turns.mediaTag': (v) => `Media ${v?.['tokens'] ?? '0'}`,
  'contextComposition.turns.toolsTag': (v) =>
    `${v?.['count'] ?? 0} tool call(s)`,
  'contextComposition.turns.hiddenThoughts': (v) =>
    `${v?.['count'] ?? 0} hidden thought(s) omitted`,
  'contextComposition.turns.microcompacted': 'Microcompacted',
  'contextComposition.turns.userHeading': 'User prompt',
  'contextComposition.turns.assistantHeading': 'Assistant reply',
  'contextComposition.turns.noVisiblePreview':
    'No user-visible message text in this turn (tool or system metadata only).',
  'contextComposition.truncated': 'Preview truncated for size.',
  'contextComposition.showContent': 'Show content',
  'contextComposition.hideContent': 'Hide content',
};

export const CONTEXT_COMPOSITION_MESSAGES_ZH: Record<string, MessageEntry> = {
  'contextComposition.title': '上下文组成',
  'contextComposition.collapsedHint':
    '按需查看系统提示分层、启动上下文、压缩摘要与轮次占用',
  'contextComposition.loading': '正在读取当前上下文组成…',
  'contextComposition.error': '无法读取上下文组成。',
  'contextComposition.retry': '重试',
  'contextComposition.unavailable': '当前会话暂不支持查看上下文组成。',
  'contextComposition.activeContextNote':
    '仅反映当前活跃上下文窗口，不等同于会话累计消耗。',
  'contextComposition.lastReported': (v) =>
    `最近请求实报：${v?.['tokens'] ?? '0'}`,
  'contextComposition.redactionNotice': (v) =>
    `已隐藏 ${v?.['internal'] ?? 0} 项内部层 · 已省略 ${v?.['thoughts'] ?? 0} 段隐藏推理 · 已脱敏 ${v?.['secrets'] ?? 0} 处密钥`,
  'contextComposition.badge.actual': '真实',
  'contextComposition.badge.estimated': '估算',
  'contextComposition.badge.compressed': '已压缩',
  'contextComposition.badge.unavailable': '不可用',
  'contextComposition.badge.metadataOnly': '仅元信息',
  'contextComposition.badge.userVisible': '可见',
  'contextComposition.searchLabel': '搜索可见的上下文组成内容',
  'contextComposition.searchPlaceholder':
    '搜索系统提示层、启动上下文、压缩摘要、轮次…',
  'contextComposition.searchClear': '清除搜索',
  'contextComposition.searchMatches': (v) => `匹配 ${v?.['count'] ?? 0} 项`,
  'contextComposition.searchEmpty':
    '用户可见的上下文内容中未找到匹配项（内部指令与隐藏推理已排除）。',
  'contextComposition.section.systemPrompt': '系统提示分层',
  'contextComposition.section.startupContext': '启动上下文',
  'contextComposition.section.compression': '压缩摘要',
  'contextComposition.section.turns': '按轮次消息占用',
  'contextComposition.tier.stable': '稳定前缀',
  'contextComposition.tier.context': '上下文层',
  'contextComposition.tier.volatile': '易变尾部',
  'contextComposition.layer.builtinSystem': '内置系统提示词',
  'contextComposition.layer.customSystem': '自定义系统提示词',
  'contextComposition.layer.outputStyle': (v) =>
    `输出风格：${v?.['name'] ?? ''}`,
  'contextComposition.layer.mediaGuidance': '多模态媒体引导',
  'contextComposition.layer.instructionFiles': (v) =>
    `指令文件（${v?.['count'] ?? 0}）`,
  'contextComposition.layer.appendSystem': '追加系统指令',
  'contextComposition.layer.autoMemory': '自动记忆提示层',
  'contextComposition.layer.internalWithheld':
    '宿主托管的内部指令正文不予展示。',
  'contextComposition.layer.sandboxFlag': '沙箱已启用',
  'contextComposition.startup.empty': '当前活跃历史中无启动上下文。',
  'contextComposition.startup.skipped': '本会话已跳过启动上下文。',
  'contextComposition.startup.environment': '环境上下文',
  'contextComposition.startup.gitSnapshot': 'Git 快照',
  'contextComposition.startup.dateReminder': '日期上下文',
  'contextComposition.startup.mcpInstructions': 'MCP 服务器说明',
  'contextComposition.startup.deferredTools': '延迟工具索引',
  'contextComposition.startup.unknownPrelude': '宿主启动上下文',
  'contextComposition.startup.mcpServers': (v) =>
    `服务器：${v?.['names'] ?? ''}`,
  'contextComposition.startup.deferredToolsCount': (v) =>
    `已索引 ${v?.['count'] ?? 0} 个延迟工具`,
  'contextComposition.compression.notCompressed': '当前活跃历史尚未压缩。',
  'contextComposition.compression.summaryTokens': (v) =>
    `摘要：约 ${v?.['tokens'] ?? '0'} tokens`,
  'contextComposition.compression.attachmentsTokens': (v) =>
    `恢复上下文：${v?.['count'] ?? 0} 块（约 ${v?.['tokens'] ?? '0'}）`,
  'contextComposition.compression.retainedTail': '摘要后保留了近期未压缩轮次',
  'contextComposition.compression.reduction': (v) =>
    `最近一次压缩：${v?.['before'] ?? '0'} → ${v?.['after'] ?? '0'}`,
  'contextComposition.compression.count': (v) =>
    `本会话共压缩 ${v?.['count'] ?? 0} 次`,
  'contextComposition.compression.analysisExcluded':
    '已剥离内部压缩推理草稿（<analysis>）。',
  'contextComposition.compression.noVisibleSummary':
    '当前历史已压缩，但无用户可见摘要正文。',
  'contextComposition.turns.empty': '当前尚无活跃对话轮次。',
  'contextComposition.turns.count': (v) => `${v?.['count'] ?? 0} 轮`,
  'contextComposition.turns.truncatedNotice': (v) =>
    `仅展示最近 ${v?.['shown'] ?? 0} / ${v?.['total'] ?? 0} 轮（已省略更早 ${v?.['omitted'] ?? 0} 轮）。`,
  'contextComposition.turns.turnLabel': (v) => `第 ${v?.['num'] ?? 0} 轮`,
  'contextComposition.turns.breakdown': (v) =>
    `用户 ${v?.['user'] ?? '0'} · 助手 ${v?.['assistant'] ?? '0'} · 工具 ${v?.['tools'] ?? '0'}`,
  'contextComposition.turns.mediaTag': (v) => `媒体 ${v?.['tokens'] ?? '0'}`,
  'contextComposition.turns.toolsTag': (v) => `${v?.['count'] ?? 0} 次工具调用`,
  'contextComposition.turns.hiddenThoughts': (v) =>
    `已省略 ${v?.['count'] ?? 0} 段隐藏推理`,
  'contextComposition.turns.microcompacted': '已微压缩',
  'contextComposition.turns.userHeading': '用户输入',
  'contextComposition.turns.assistantHeading': '助手回复',
  'contextComposition.turns.noVisiblePreview':
    '本轮无用户可见正文（仅含工具或系统元信息）。',
  'contextComposition.truncated': '内容较长，预览已截断。',
  'contextComposition.showContent': '查看内容',
  'contextComposition.hideContent': '收起内容',
};

export const CONTEXT_COMPOSITION_MESSAGES_ZH_TW: Record<string, MessageEntry> =
  {
    'contextComposition.title': '上下文組成',
    'contextComposition.collapsedHint':
      '按需檢視系統提示分層、啟動上下文、壓縮摘要與輪次佔用',
    'contextComposition.loading': '正在讀取目前上下文組成…',
    'contextComposition.error': '無法讀取上下文組成。',
    'contextComposition.retry': '重試',
    'contextComposition.unavailable': '目前工作階段不支援檢視上下文組成。',
    'contextComposition.activeContextNote':
      '僅反映目前使用中的上下文視窗，不等同於工作階段累計消耗。',
    'contextComposition.lastReported': (v) =>
      `最近請求實報：${v?.['tokens'] ?? '0'}`,
    'contextComposition.redactionNotice': (v) =>
      `已隱藏 ${v?.['internal'] ?? 0} 項內部層 · 已省略 ${v?.['thoughts'] ?? 0} 段隱藏推理 · 已遮罩 ${v?.['secrets'] ?? 0} 處金鑰`,
    'contextComposition.badge.actual': '真實',
    'contextComposition.badge.estimated': '估算',
    'contextComposition.badge.compressed': '已壓縮',
    'contextComposition.badge.unavailable': '不可用',
    'contextComposition.badge.metadataOnly': '僅中繼資料',
    'contextComposition.badge.userVisible': '可見',
    'contextComposition.searchLabel': '搜尋可見的上下文組成內容',
    'contextComposition.searchPlaceholder':
      '搜尋系統提示層、啟動上下文、壓縮摘要、輪次…',
    'contextComposition.searchClear': '清除搜尋',
    'contextComposition.searchMatches': (v) => `符合 ${v?.['count'] ?? 0} 項`,
    'contextComposition.searchEmpty':
      '使用者可見的上下文內容中找不到符合項目（已排除內部指令與隱藏推理）。',
    'contextComposition.section.systemPrompt': '系統提示分層',
    'contextComposition.section.startupContext': '啟動上下文',
    'contextComposition.section.compression': '壓縮摘要',
    'contextComposition.section.turns': '按輪次訊息佔用',
    'contextComposition.tier.stable': '穩定前綴',
    'contextComposition.tier.context': '上下文層',
    'contextComposition.tier.volatile': '變動尾部',
    'contextComposition.layer.builtinSystem': '內建系統提示詞',
    'contextComposition.layer.customSystem': '自訂系統提示詞',
    'contextComposition.layer.outputStyle': (v) =>
      `輸出風格：${v?.['name'] ?? ''}`,
    'contextComposition.layer.mediaGuidance': '多媒體引導',
    'contextComposition.layer.instructionFiles': (v) =>
      `指令檔案（${v?.['count'] ?? 0}）`,
    'contextComposition.layer.appendSystem': '附加系統指令',
    'contextComposition.layer.autoMemory': '自動記憶提示層',
    'contextComposition.layer.internalWithheld':
      '主機託管的內部指令本文不予顯示。',
    'contextComposition.layer.sandboxFlag': '沙箱已啟用',
    'contextComposition.startup.empty': '目前歷史中無啟動上下文。',
    'contextComposition.startup.skipped': '此工作階段已略過啟動上下文。',
    'contextComposition.startup.environment': '環境上下文',
    'contextComposition.startup.gitSnapshot': 'Git 快照',
    'contextComposition.startup.dateReminder': '日期上下文',
    'contextComposition.startup.mcpInstructions': 'MCP 伺服器說明',
    'contextComposition.startup.deferredTools': '延遲工具索引',
    'contextComposition.startup.unknownPrelude': '主機啟動上下文',
    'contextComposition.startup.mcpServers': (v) =>
      `伺服器：${v?.['names'] ?? ''}`,
    'contextComposition.startup.deferredToolsCount': (v) =>
      `已索引 ${v?.['count'] ?? 0} 個延遲工具`,
    'contextComposition.compression.notCompressed': '目前歷史尚未壓縮。',
    'contextComposition.compression.summaryTokens': (v) =>
      `摘要：約 ${v?.['tokens'] ?? '0'} tokens`,
    'contextComposition.compression.attachmentsTokens': (v) =>
      `還原上下文：${v?.['count'] ?? 0} 區塊（約 ${v?.['tokens'] ?? '0'}）`,
    'contextComposition.compression.retainedTail': '摘要後保留了近期未壓縮輪次',
    'contextComposition.compression.reduction': (v) =>
      `最近一次壓縮：${v?.['before'] ?? '0'} → ${v?.['after'] ?? '0'}`,
    'contextComposition.compression.count': (v) =>
      `此工作階段共壓縮 ${v?.['count'] ?? 0} 次`,
    'contextComposition.compression.analysisExcluded':
      '已移除內部壓縮推理草稿（<analysis>）。',
    'contextComposition.compression.noVisibleSummary':
      '目前歷史已壓縮，但沒有使用者可見的摘要本文。',
    'contextComposition.turns.empty': '目前尚無對話輪次。',
    'contextComposition.turns.count': (v) => `${v?.['count'] ?? 0} 輪`,
    'contextComposition.turns.truncatedNotice': (v) =>
      `僅顯示最近 ${v?.['shown'] ?? 0} / ${v?.['total'] ?? 0} 輪（已省略更早 ${v?.['omitted'] ?? 0} 輪）。`,
    'contextComposition.turns.turnLabel': (v) => `第 ${v?.['num'] ?? 0} 輪`,
    'contextComposition.turns.breakdown': (v) =>
      `使用者 ${v?.['user'] ?? '0'} · 助手 ${v?.['assistant'] ?? '0'} · 工具 ${v?.['tools'] ?? '0'}`,
    'contextComposition.turns.mediaTag': (v) => `媒體 ${v?.['tokens'] ?? '0'}`,
    'contextComposition.turns.toolsTag': (v) =>
      `${v?.['count'] ?? 0} 次工具呼叫`,
    'contextComposition.turns.hiddenThoughts': (v) =>
      `已省略 ${v?.['count'] ?? 0} 段隱藏推理`,
    'contextComposition.turns.microcompacted': '已微壓縮',
    'contextComposition.turns.userHeading': '使用者輸入',
    'contextComposition.turns.assistantHeading': '助手回覆',
    'contextComposition.turns.noVisiblePreview':
      '本輪無使用者可見本文（僅含工具或系統中繼資料）。',
    'contextComposition.truncated': '內容較長，預覽已截斷。',
    'contextComposition.showContent': '檢視內容',
    'contextComposition.hideContent': '收合內容',
  };

export const CONTEXT_COMPOSITION_MESSAGES_RU: Record<string, MessageEntry> = {
  'contextComposition.title': 'Состав контекста',
  'contextComposition.collapsedHint':
    'Слои системного промпта, стартовый контекст, сжатие и ходы',
  'contextComposition.loading': 'Загрузка состава активного контекста…',
  'contextComposition.error': 'Не удалось загрузить состав контекста.',
  'contextComposition.retry': 'Повторить',
  'contextComposition.unavailable':
    'Просмотр состава контекста недоступен для этой сессии.',
  'contextComposition.activeContextNote':
    'Только активное окно контекста — не совокупный расход сессии.',
  'contextComposition.lastReported': (v) =>
    `Последний запрос: ${v?.['tokens'] ?? '0'} (факт)`,
  'contextComposition.redactionNotice': (v) =>
    `Скрыто внутр. слоёв: ${v?.['internal'] ?? 0} · Опущено скрытых рассуждений: ${v?.['thoughts'] ?? 0} · Скрыто секретов: ${v?.['secrets'] ?? 0}`,
  'contextComposition.badge.actual': 'Факт',
  'contextComposition.badge.estimated': 'Оценка',
  'contextComposition.badge.compressed': 'Сжато',
  'contextComposition.badge.unavailable': 'Недоступно',
  'contextComposition.badge.metadataOnly': 'Только метаданные',
  'contextComposition.badge.userVisible': 'Видимо',
  'contextComposition.searchLabel': 'Поиск по видимому составу контекста',
  'contextComposition.searchPlaceholder':
    'Поиск по слоям, старту, сводке сжатия, ходам…',
  'contextComposition.searchClear': 'Очистить поиск',
  'contextComposition.searchMatches': (v) => `Совпадений: ${v?.['count'] ?? 0}`,
  'contextComposition.searchEmpty':
    'В видимом содержимом контекста совпадений нет. Внутренние инструкции и скрытые рассуждения исключены.',
  'contextComposition.section.systemPrompt': 'Слои системного промпта',
  'contextComposition.section.startupContext': 'Стартовый контекст',
  'contextComposition.section.compression': 'Сводка сжатия',
  'contextComposition.section.turns': 'Активные ходы сообщений',
  'contextComposition.tier.stable': 'Стабильный префикс',
  'contextComposition.tier.context': 'Слой контекста',
  'contextComposition.tier.volatile': 'Изменяемый хвост',
  'contextComposition.layer.builtinSystem': 'Встроенный системный промпт',
  'contextComposition.layer.customSystem': 'Пользовательский системный промпт',
  'contextComposition.layer.outputStyle': (v) =>
    `Стиль вывода: ${v?.['name'] ?? ''}`,
  'contextComposition.layer.mediaGuidance': 'Мультимедийные правила',
  'contextComposition.layer.instructionFiles': (v) =>
    `Файлы инструкций (${v?.['count'] ?? 0})`,
  'contextComposition.layer.appendSystem': 'Добавленные системные инструкции',
  'contextComposition.layer.autoMemory': 'Слой автопамяти',
  'contextComposition.layer.internalWithheld':
    'Внутренние инструкции хоста не отображаются.',
  'contextComposition.layer.sandboxFlag': 'Песочница активна',
  'contextComposition.startup.empty':
    'В активной истории нет стартового контекста.',
  'contextComposition.startup.skipped':
    'Стартовый контекст пропущен для сессии.',
  'contextComposition.startup.environment': 'Контекст окружения',
  'contextComposition.startup.gitSnapshot': 'Снимок Git',
  'contextComposition.startup.dateReminder': 'Контекст даты',
  'contextComposition.startup.mcpInstructions': 'Инструкции серверов MCP',
  'contextComposition.startup.deferredTools': 'Индекс отложенных инструментов',
  'contextComposition.startup.unknownPrelude': 'Стартовый контекст хоста',
  'contextComposition.startup.mcpServers': (v) =>
    `Серверы: ${v?.['names'] ?? ''}`,
  'contextComposition.startup.deferredToolsCount': (v) =>
    `Проиндексировано отложенных инструментов: ${v?.['count'] ?? 0}`,
  'contextComposition.compression.notCompressed':
    'Активная история ещё не сжималась.',
  'contextComposition.compression.summaryTokens': (v) =>
    `Сводка: ~${v?.['tokens'] ?? '0'} токенов`,
  'contextComposition.compression.attachmentsTokens': (v) =>
    `Восстановлено блоков: ${v?.['count'] ?? 0} (~${v?.['tokens'] ?? '0'})`,
  'contextComposition.compression.retainedTail':
    'После сводки сохранены недавние несжатые ходы',
  'contextComposition.compression.reduction': (v) =>
    `Последнее сжатие: ${v?.['before'] ?? '0'} → ${v?.['after'] ?? '0'}`,
  'contextComposition.compression.count': (v) =>
    `Сжатий в сессии: ${v?.['count'] ?? 0}`,
  'contextComposition.compression.analysisExcluded':
    'Внутренний черновик сжатия (<analysis>) исключён.',
  'contextComposition.compression.noVisibleSummary':
    'Сжатие активно, но видимый текст сводки недоступен.',
  'contextComposition.turns.empty': 'Активных ходов диалога пока нет.',
  'contextComposition.turns.count': (v) => `Ходов: ${v?.['count'] ?? 0}`,
  'contextComposition.turns.truncatedNotice': (v) =>
    `Показаны последние ${v?.['shown'] ?? 0} из ${v?.['total'] ?? 0} ходов (пропущено более ранних: ${v?.['omitted'] ?? 0}).`,
  'contextComposition.turns.turnLabel': (v) => `Ход №${v?.['num'] ?? 0}`,
  'contextComposition.turns.breakdown': (v) =>
    `Пользователь ${v?.['user'] ?? '0'} · Ассистент ${v?.['assistant'] ?? '0'} · Инструменты ${v?.['tools'] ?? '0'}`,
  'contextComposition.turns.mediaTag': (v) => `Медиа ${v?.['tokens'] ?? '0'}`,
  'contextComposition.turns.toolsTag': (v) =>
    `Вызовов инструментов: ${v?.['count'] ?? 0}`,
  'contextComposition.turns.hiddenThoughts': (v) =>
    `Опущено скрытых рассуждений: ${v?.['count'] ?? 0}`,
  'contextComposition.turns.microcompacted': 'Микросжато',
  'contextComposition.turns.userHeading': 'Запрос пользователя',
  'contextComposition.turns.assistantHeading': 'Ответ ассистента',
  'contextComposition.turns.noVisiblePreview':
    'В этом ходе нет видимого текста (только метаданные инструментов или системы).',
  'contextComposition.truncated': 'Предпросмотр усечён из-за размера.',
  'contextComposition.showContent': 'Показать содержимое',
  'contextComposition.hideContent': 'Скрыть содержимое',
};

export const CONTEXT_COMPOSITION_MESSAGES_AR: Record<string, MessageEntry> = {
  'contextComposition.title': 'تكوين السياق',
  'contextComposition.collapsedHint':
    'فحص طبقات موجّه النظام وسياق البدء وملخص الضغط والأدوار',
  'contextComposition.loading': 'جارٍ تحميل تكوين السياق النشط…',
  'contextComposition.error': 'تعذر تحميل تكوين السياق.',
  'contextComposition.retry': 'إعادة المحاولة',
  'contextComposition.unavailable': 'فحص تكوين السياق غير متاح لهذه الجلسة.',
  'contextComposition.activeContextNote':
    'نافذة السياق النشطة فقط — وليست إجمالي استهلاك الجلسة التراكمي.',
  'contextComposition.lastReported': (v) =>
    `آخر طلب مُبلّغ: ${v?.['tokens'] ?? '0'}`,
  'contextComposition.redactionNotice': (v) =>
    `تم حجب ${v?.['internal'] ?? 0} طبقة داخلية · استبعاد ${v?.['thoughts'] ?? 0} كتلة تفكير مخفية · تنقيح ${v?.['secrets'] ?? 0} سر`,
  'contextComposition.badge.actual': 'مُبلّغ',
  'contextComposition.badge.estimated': 'تقديري',
  'contextComposition.badge.compressed': 'مضغوط',
  'contextComposition.badge.unavailable': 'غير متاح',
  'contextComposition.badge.metadataOnly': 'بيانات وصفية فقط',
  'contextComposition.badge.userVisible': 'مرئي',
  'contextComposition.searchLabel': 'البحث في محتوى تكوين السياق المرئي',
  'contextComposition.searchPlaceholder':
    'ابحث في الطبقات وسياق البدء والملخص والأدوار…',
  'contextComposition.searchClear': 'مسح البحث',
  'contextComposition.searchMatches': (v) => `النتائج: ${v?.['count'] ?? 0}`,
  'contextComposition.searchEmpty':
    'لا توجد نتائج في محتوى السياق المرئي للمستخدم. التعليمات الداخلية والتفكير المخفي مستبعدان.',
  'contextComposition.section.systemPrompt': 'طبقات موجّه النظام',
  'contextComposition.section.startupContext': 'سياق البدء',
  'contextComposition.section.compression': 'ملخص الضغط',
  'contextComposition.section.turns': 'أدوار الرسائل النشطة',
  'contextComposition.tier.stable': 'بادئة مستقرة',
  'contextComposition.tier.context': 'طبقة السياق',
  'contextComposition.tier.volatile': 'ذيل متغيّر',
  'contextComposition.layer.builtinSystem': 'موجّه النظام المدمج',
  'contextComposition.layer.customSystem': 'موجّه نظام مخصص',
  'contextComposition.layer.outputStyle': (v) =>
    `نمط الإخراج: ${v?.['name'] ?? ''}`,
  'contextComposition.layer.mediaGuidance': 'إرشادات الوسائط',
  'contextComposition.layer.instructionFiles': (v) =>
    `ملفات التعليمات (${v?.['count'] ?? 0})`,
  'contextComposition.layer.appendSystem': 'تعليمات نظام مُلحقة',
  'contextComposition.layer.autoMemory': 'طبقة الذاكرة التلقائية',
  'contextComposition.layer.internalWithheld':
    'التعليمات الداخلية المُدارة من المضيف غير معروضة.',
  'contextComposition.layer.sandboxFlag': 'بيئة العزل نشطة',
  'contextComposition.startup.empty': 'لا يوجد سياق بدء في السجل النشط.',
  'contextComposition.startup.skipped': 'تم تخطي سياق البدء لهذه الجلسة.',
  'contextComposition.startup.environment': 'سياق البيئة',
  'contextComposition.startup.gitSnapshot': 'لقطة Git',
  'contextComposition.startup.dateReminder': 'سياق التاريخ',
  'contextComposition.startup.mcpInstructions': 'تعليمات خوادم MCP',
  'contextComposition.startup.deferredTools': 'فهرس الأدوات المؤجّلة',
  'contextComposition.startup.unknownPrelude': 'سياق بدء المضيف',
  'contextComposition.startup.mcpServers': (v) =>
    `الخوادم: ${v?.['names'] ?? ''}`,
  'contextComposition.startup.deferredToolsCount': (v) =>
    `تمت فهرسة ${v?.['count'] ?? 0} أداة مؤجّلة`,
  'contextComposition.compression.notCompressed': 'لم يتم ضغط السجل النشط بعد.',
  'contextComposition.compression.summaryTokens': (v) =>
    `الملخص: ~${v?.['tokens'] ?? '0'} رمز`,
  'contextComposition.compression.attachmentsTokens': (v) =>
    `السياق المستعاد: ${v?.['count'] ?? 0} كتلة (~${v?.['tokens'] ?? '0'})`,
  'contextComposition.compression.retainedTail':
    'تم الاحتفاظ بالأدوار الحديثة غير المضغوطة بعد الملخص',
  'contextComposition.compression.reduction': (v) =>
    `آخر ضغط: ${v?.['before'] ?? '0'} ← ${v?.['after'] ?? '0'}`,
  'contextComposition.compression.count': (v) =>
    `عدد عمليات الضغط في الجلسة: ${v?.['count'] ?? 0}`,
  'contextComposition.compression.analysisExcluded':
    'تم استبعاد مسودة الضغط الداخلية (<analysis>).',
  'contextComposition.compression.noVisibleSummary':
    'الضغط نشط، لكن لا يتوفر نص ملخص مرئي للمستخدم.',
  'contextComposition.turns.empty': 'لا توجد أدوار محادثة نشطة بعد.',
  'contextComposition.turns.count': (v) => `${v?.['count'] ?? 0} دور`,
  'contextComposition.turns.truncatedNotice': (v) =>
    `عرض أحدث ${v?.['shown'] ?? 0} من ${v?.['total'] ?? 0} دور نشط (تم استبعاد ${v?.['omitted'] ?? 0} أقدم).`,
  'contextComposition.turns.turnLabel': (v) => `الدور #${v?.['num'] ?? 0}`,
  'contextComposition.turns.breakdown': (v) =>
    `المستخدم ${v?.['user'] ?? '0'} · المساعد ${v?.['assistant'] ?? '0'} · الأدوات ${v?.['tools'] ?? '0'}`,
  'contextComposition.turns.mediaTag': (v) => `الوسائط ${v?.['tokens'] ?? '0'}`,
  'contextComposition.turns.toolsTag': (v) =>
    `${v?.['count'] ?? 0} استدعاء أداة`,
  'contextComposition.turns.hiddenThoughts': (v) =>
    `تم استبعاد ${v?.['count'] ?? 0} كتلة تفكير مخفية`,
  'contextComposition.turns.microcompacted': 'مضغوط جزئياً',
  'contextComposition.turns.userHeading': 'طلب المستخدم',
  'contextComposition.turns.assistantHeading': 'رد المساعد',
  'contextComposition.turns.noVisiblePreview':
    'لا يوجد نص مرئي للمستخدم في هذا الدور (بيانات أدوات أو نظام فقط).',
  'contextComposition.truncated': 'تم اقتطاع المعاينة للحجم.',
  'contextComposition.showContent': 'عرض المحتوى',
  'contextComposition.hideContent': 'إخفاء المحتوى',
};
