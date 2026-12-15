/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

type MessageVars = Record<string, string | number>;
type MessageEntry = string | ((vars?: MessageVars) => string);

export const CONTEXT_REQUEST_MESSAGES_EN: Record<string, MessageEntry> = {
  'contextRequests.sectionTitle': 'Actual model requests',
  'contextRequests.statusOff': 'Off',
  'contextRequests.statusUnavailable': 'Unavailable',
  'contextRequests.statusCount': (v) => `${v?.count ?? 0} captured`,
  'contextRequests.unavailableBody':
    'Actual model request inspection is only available for live local daemon sessions in trusted workspaces. Historical transcripts are never presented as actual requests.',
  'contextRequests.untrustedBody':
    'Actual model request inspection is unavailable until this workspace is trusted.',
  'contextRequests.loadError': 'Could not load actual model requests.',
  'contextRequests.optInNotice':
    'Off by default. When enabled, keeps up to 12 sanitized actual requests in memory for this session only (never written to disk, never calls the model). System instructions, hidden reasoning, headers, secrets, and raw tool payloads are omitted. Disabling or closing the session clears memory immediately.',
  'contextRequests.enableCapture': 'Enable capture for this session',
  'contextRequests.stopAndClear': 'Stop & clear',
  'contextRequests.clearCaptured': 'Clear',
  'contextRequests.refresh': 'Refresh',
  'contextRequests.captureActiveSummary': (v) =>
    `Capture on · ${v?.count ?? 0}/${v?.max ?? 12} requests in memory`,
  'contextRequests.truncatedNote': 'Oldest requests evicted by memory cap.',
  'contextRequests.emptyAfterEnable':
    'Capture is active for this session. Send a message to inspect the actual ordered model request; past transcript turns are not backfilled.',
  'contextRequests.boundaryNote':
    'Structure only, before provider encoding. Configuration first, then parts in input order. User-role parts may include generated context.',
  'contextRequests.tabSequence': 'Order',
  'contextRequests.tabDiff': 'Compare',
  'contextRequests.tabCompression': 'Compression',
  'contextRequests.requestOption': (v) =>
    `#${v?.seq ?? 0} · ${v?.time ?? ''} · ${v?.tokens ?? ''}`,
  'contextRequests.requestMetaModel': (v) => `Model: ${v?.model ?? '—'}`,
  'contextRequests.requestMetaReported': (v) => `Prompt: ${v?.prompt ?? '—'}`,
  'contextRequests.requestMetaCached': (v) => `Cached: ${v?.cached ?? '0'}`,
  'contextRequests.requestMetaEstimated': (v) =>
    `Est. total: ~${v?.tokens ?? '0'}`,
  'contextRequests.requestMetaOmitted': (v) =>
    `${v?.count ?? 0} hidden/metadata`,
  'contextRequests.requestMetaRedacted': (v) => `${v?.count ?? 0} redacted`,
  'contextRequests.entriesTruncated': (v) =>
    `Showing first ${v?.shown ?? 0} of ${v?.total ?? 0} entries.`,
  'contextRequests.outcome.in_flight': 'In flight',
  'contextRequests.outcome.success': 'OK',
  'contextRequests.outcome.error': 'Error',
  'contextRequests.outcome.cancelled': 'Cancelled',
  'contextRequests.kind.system_instruction': 'System instructions',
  'contextRequests.kind.tool_declarations': 'Tool declarations',
  'contextRequests.kind.system_context': 'System context',
  'contextRequests.kind.compaction_summary': 'Compression summary',
  'contextRequests.kind.compaction_bridge': 'Compression bridge',
  'contextRequests.kind.user_message': 'User message',
  'contextRequests.kind.assistant_message': 'Assistant reply',
  'contextRequests.kind.hidden_reasoning': 'Hidden reasoning',
  'contextRequests.kind.tool_call': 'Tool call',
  'contextRequests.kind.tool_result': 'Tool result',
  'contextRequests.kind.media_attachment': 'Media attachment',
  'contextRequests.kind.other_omitted': 'Other entry',
  'contextRequests.omitted.internal_instruction': 'Internal instruction hidden',
  'contextRequests.omitted.hidden_reasoning': 'Hidden reasoning omitted',
  'contextRequests.omitted.raw_tool_payload': 'Raw tool payload hidden',
  'contextRequests.omitted.binary_media': 'Binary payload hidden',
  'contextRequests.omitted.unclassified_part': 'Unclassified content hidden',
  'contextRequests.badgeRedacted': 'Redacted',
  'contextRequests.badgeTruncated': 'Trimmed',
  'contextRequests.toolDeclSummary': (v) =>
    `${v?.count ?? 0} tools: ${v?.names ?? ''}`,
  'contextRequests.toolCallKeys': (v) => `Args: ${v?.keys ?? 'none'}`,
  'contextRequests.toolResultStatus': (v) =>
    `Status: ${v?.status ?? 'unknown'}`,
  'contextRequests.mediaMime': (v) => `MIME: ${v?.mime ?? ''}`,
  'contextRequests.diffNeedTwo':
    'Capture at least 2 actual requests in this session to compare changes.',
  'contextRequests.diffFrom': 'From',
  'contextRequests.diffTo': 'To',
  'contextRequests.diffAdded': (v) => `+${v?.count ?? 0} added`,
  'contextRequests.diffRemoved': (v) => `-${v?.count ?? 0} removed`,
  'contextRequests.diffModified': (v) => `~${v?.count ?? 0} changed`,
  'contextRequests.diffUnchanged': (v) => `${v?.count ?? 0} kept`,
  'contextRequests.diffPromptDelta': (v) => `Prompt Δ ${v?.delta ?? ''}`,
  'contextRequests.diffEstimatedDelta': (v) => `Est. Δ ${v?.delta ?? ''}`,
  'contextRequests.filterAll': 'All',
  'contextRequests.filterChanged': 'Changed',
  'contextRequests.filterAdded': 'Added',
  'contextRequests.filterRemoved': 'Removed',
  'contextRequests.locatePrev': 'Previous change',
  'contextRequests.locateNext': 'Next change',
  'contextRequests.locatePosition': (v) =>
    `${v?.current ?? 0}/${v?.total ?? 0}`,
  'contextRequests.noDiffMatches': 'No entries match this filter.',
  'contextRequests.changeBadge.added': 'Added',
  'contextRequests.changeBadge.removed': 'Removed',
  'contextRequests.changeBadge.modified': 'Changed',
  'contextRequests.changeBadge.unchanged': 'Kept',
  'contextRequests.compressionEmpty':
    'No compression events observed while capture has been enabled.',
  'contextRequests.compressionSummary': (v) =>
    `Compression #${v?.id ?? 0} · ${v?.before ?? '—'} → ${v?.after ?? '—'}`,
  'contextRequests.compressionCompareAction': 'Compare before & after',
  'contextRequests.compressionStatus.ready': (v) =>
    `Evidence ready: Request #${v?.before ?? '?'} → Request #${v?.after ?? '?'}`,
  'contextRequests.compressionStatus.awaiting_after_request': (v) =>
    `Captured before compression (#${v?.before ?? '?'}). Send a message to capture the first post-compression request.`,
  'contextRequests.compressionStatus.missing_before_request':
    'Compression ran before any request was captured in this session; pre-compression request snapshot is unavailable.',
  'contextRequests.compressionStatus.before_evicted':
    'The pre-compression request was evicted by the memory limit; cannot compare.',
  'contextRequests.compressionStatus.after_evicted':
    'The post-compression request was evicted by the memory limit; cannot compare.',
  'contextRequests.trigger.manual': 'Manual',
  'contextRequests.trigger.token_limit': 'Auto (token limit)',
  'contextRequests.trigger.image_overflow': 'Auto (image limit)',
  'contextRequests.trigger.payload_overflow': 'Auto (payload limit)',
};

export const CONTEXT_REQUEST_MESSAGES_ZH: Record<string, MessageEntry> = {
  'contextRequests.sectionTitle': '实际模型请求',
  'contextRequests.statusOff': '未开启',
  'contextRequests.statusUnavailable': '不可用',
  'contextRequests.statusCount': (v) => `已采集 ${v?.count ?? 0} 次`,
  'contextRequests.unavailableBody':
    '仅受信任工作区的本地实时会话支持检查实际模型请求；不会把历史转录包装成实际请求。',
  'contextRequests.untrustedBody': '当前工作区未受信任，实际请求检查不可用。',
  'contextRequests.loadError': '加载实际模型请求失败。',
  'contextRequests.optInNotice':
    '默认关闭。主动开启后仅在当前会话内存中保留最近 12 次安全投影的实际请求（不写磁盘、不调用模型），自动隐藏系统指令、隐藏推理、请求头、凭证与工具原始负载；关闭采集或会话时立即清空。',
  'contextRequests.enableCapture': '开启本次会话采集',
  'contextRequests.stopAndClear': '停止并清空',
  'contextRequests.clearCaptured': '清空',
  'contextRequests.refresh': '刷新',
  'contextRequests.captureActiveSummary': (v) =>
    `采集中 · 内存已保留 ${v?.count ?? 0}/${v?.max ?? 12} 次请求`,
  'contextRequests.truncatedNote': '达到内存上限，最早的请求已自动淘汰。',
  'contextRequests.emptyAfterEnable':
    '本次会话已开启采集。发送新消息后将按顺序显示实际发往模型的安全投影；不会回填历史转录。',
  'contextRequests.boundaryNote':
    '仅展示适配器编码前的结构。先列配置，再按输入顺序列出各项。用户角色可能含自动注入的上下文。',
  'contextRequests.tabSequence': '顺序',
  'contextRequests.tabDiff': '对比',
  'contextRequests.tabCompression': '压缩前后',
  'contextRequests.requestOption': (v) =>
    `#${v?.seq ?? 0} · ${v?.time ?? ''} · ${v?.tokens ?? ''}`,
  'contextRequests.requestMetaModel': (v) => `模型：${v?.model ?? '—'}`,
  'contextRequests.requestMetaReported': (v) => `实测输入：${v?.prompt ?? '—'}`,
  'contextRequests.requestMetaCached': (v) => `缓存命中：${v?.cached ?? '0'}`,
  'contextRequests.requestMetaEstimated': (v) =>
    `估算总量：~${v?.tokens ?? '0'}`,
  'contextRequests.requestMetaOmitted': (v) =>
    `${v?.count ?? 0} 项隐藏/仅元数据`,
  'contextRequests.requestMetaRedacted': (v) => `${v?.count ?? 0} 项已脱敏`,
  'contextRequests.entriesTruncated': (v) =>
    `仅展示前 ${v?.shown ?? 0} / ${v?.total ?? 0} 条。`,
  'contextRequests.outcome.in_flight': '进行中',
  'contextRequests.outcome.success': '成功',
  'contextRequests.outcome.error': '错误',
  'contextRequests.outcome.cancelled': '已取消',
  'contextRequests.kind.system_instruction': '系统指令',
  'contextRequests.kind.tool_declarations': '工具声明',
  'contextRequests.kind.system_context': '系统上下文',
  'contextRequests.kind.compaction_summary': '压缩摘要',
  'contextRequests.kind.compaction_bridge': '压缩衔接',
  'contextRequests.kind.user_message': '用户消息',
  'contextRequests.kind.assistant_message': '助手回复',
  'contextRequests.kind.hidden_reasoning': '隐藏推理',
  'contextRequests.kind.tool_call': '工具调用',
  'contextRequests.kind.tool_result': '工具结果',
  'contextRequests.kind.media_attachment': '媒体附件',
  'contextRequests.kind.other_omitted': '其他条目',
  'contextRequests.omitted.internal_instruction': '内部指令已隐藏',
  'contextRequests.omitted.hidden_reasoning': '隐藏推理已省略',
  'contextRequests.omitted.raw_tool_payload': '工具原始负载已隐藏',
  'contextRequests.omitted.binary_media': '二进制数据已隐藏',
  'contextRequests.omitted.unclassified_part': '未分类内容已隐藏',
  'contextRequests.badgeRedacted': '已脱敏',
  'contextRequests.badgeTruncated': '已截断',
  'contextRequests.toolDeclSummary': (v) =>
    `${v?.count ?? 0} 个工具：${v?.names ?? ''}`,
  'contextRequests.toolCallKeys': (v) => `参数键：${v?.keys ?? '无'}`,
  'contextRequests.toolResultStatus': (v) => `结果：${v?.status ?? '未知'}`,
  'contextRequests.mediaMime': (v) => `类型：${v?.mime ?? ''}`,
  'contextRequests.diffNeedTwo':
    '本次会话至少采集 2 次实际请求后才可对比变化。',
  'contextRequests.diffFrom': '基准请求',
  'contextRequests.diffTo': '目标请求',
  'contextRequests.diffAdded': (v) => `+${v?.count ?? 0} 新增`,
  'contextRequests.diffRemoved': (v) => `-${v?.count ?? 0} 移除`,
  'contextRequests.diffModified': (v) => `~${v?.count ?? 0} 变更`,
  'contextRequests.diffUnchanged': (v) => `${v?.count ?? 0} 保留`,
  'contextRequests.diffPromptDelta': (v) => `实测输入 Δ ${v?.delta ?? ''}`,
  'contextRequests.diffEstimatedDelta': (v) => `估算 Δ ${v?.delta ?? ''}`,
  'contextRequests.filterAll': '全部',
  'contextRequests.filterChanged': '仅变更',
  'contextRequests.filterAdded': '新增',
  'contextRequests.filterRemoved': '移除',
  'contextRequests.locatePrev': '上一处变更',
  'contextRequests.locateNext': '下一处变更',
  'contextRequests.locatePosition': (v) =>
    `${v?.current ?? 0}/${v?.total ?? 0}`,
  'contextRequests.noDiffMatches': '当前筛选条件下没有匹配条目。',
  'contextRequests.changeBadge.added': '新增',
  'contextRequests.changeBadge.removed': '移除',
  'contextRequests.changeBadge.modified': '变更',
  'contextRequests.changeBadge.unchanged': '保留',
  'contextRequests.compressionEmpty': '开启采集后尚未观察到上下文压缩事件。',
  'contextRequests.compressionSummary': (v) =>
    `压缩 #${v?.id ?? 0} · ${v?.before ?? '—'} → ${v?.after ?? '—'}`,
  'contextRequests.compressionCompareAction': '对比压缩前后请求',
  'contextRequests.compressionStatus.ready': (v) =>
    `真实证据就绪：请求 #${v?.before ?? '?'} → 请求 #${v?.after ?? '?'}`,
  'contextRequests.compressionStatus.awaiting_after_request': (v) =>
    `已记录压缩前请求（#${v?.before ?? '?'}），发送下一条消息后即可完成压缩前后真实对比。`,
  'contextRequests.compressionStatus.missing_before_request':
    '本次压缩发生前尚未采集到请求，缺少压缩前实际请求快照。',
  'contextRequests.compressionStatus.before_evicted':
    '压缩前请求已因内存上限被淘汰，无法进行前后对比。',
  'contextRequests.compressionStatus.after_evicted':
    '压缩后请求已因内存上限被淘汰，无法进行前后对比。',
  'contextRequests.trigger.manual': '手动触发',
  'contextRequests.trigger.token_limit': '自动（Token 上限）',
  'contextRequests.trigger.image_overflow': '自动（图片上限）',
  'contextRequests.trigger.payload_overflow': '自动（请求体上限）',
};

export const CONTEXT_REQUEST_MESSAGES_ZH_TW: Record<string, MessageEntry> = {
  'contextRequests.sectionTitle': '實際模型請求',
  'contextRequests.statusOff': '未開啟',
  'contextRequests.statusUnavailable': '不可用',
  'contextRequests.statusCount': (v) => `已採集 ${v?.count ?? 0} 次`,
  'contextRequests.unavailableBody':
    '僅受信任工作區的本機即時工作階段支援檢查實際模型請求；不會將歷史轉錄包裝成實際請求。',
  'contextRequests.untrustedBody': '目前工作區未受信任，實際請求檢查不可用。',
  'contextRequests.loadError': '載入實際模型請求失敗。',
  'contextRequests.optInNotice':
    '預設關閉。主動開啟後僅在目前工作階段記憶體中保留最近 12 次安全投影的實際請求（不寫入磁碟、不呼叫模型），自動隱藏系統指令、隱藏推理、請求標頭、憑證與工具原始負載；關閉採集或工作階段時立即清空。',
  'contextRequests.enableCapture': '開啟本次工作階段採集',
  'contextRequests.stopAndClear': '停止並清空',
  'contextRequests.clearCaptured': '清空',
  'contextRequests.refresh': '重新整理',
  'contextRequests.captureActiveSummary': (v) =>
    `採集中 · 記憶體已保留 ${v?.count ?? 0}/${v?.max ?? 12} 次請求`,
  'contextRequests.truncatedNote': '達到記憶體上限，最早的請求已自動淘汰。',
  'contextRequests.emptyAfterEnable':
    '本次工作階段已開啟採集。傳送新訊息後將依序顯示實際送往模型的安全投影；不會回填歷史轉錄。',
  'contextRequests.boundaryNote':
    '僅顯示配接器編碼前的結構。先列設定，再依輸入順序列出各項。使用者角色可能含自動注入的內容。',
  'contextRequests.tabSequence': '順序',
  'contextRequests.tabDiff': '比對',
  'contextRequests.tabCompression': '壓縮前後',
  'contextRequests.requestOption': (v) =>
    `#${v?.seq ?? 0} · ${v?.time ?? ''} · ${v?.tokens ?? ''}`,
  'contextRequests.requestMetaModel': (v) => `模型：${v?.model ?? '—'}`,
  'contextRequests.requestMetaReported': (v) => `實測輸入：${v?.prompt ?? '—'}`,
  'contextRequests.requestMetaCached': (v) => `快取命中：${v?.cached ?? '0'}`,
  'contextRequests.requestMetaEstimated': (v) =>
    `估算總量：~${v?.tokens ?? '0'}`,
  'contextRequests.requestMetaOmitted': (v) =>
    `${v?.count ?? 0} 項隱藏/僅中繼資料`,
  'contextRequests.requestMetaRedacted': (v) => `${v?.count ?? 0} 項已遮罩`,
  'contextRequests.entriesTruncated': (v) =>
    `僅顯示前 ${v?.shown ?? 0} / ${v?.total ?? 0} 筆。`,
  'contextRequests.outcome.in_flight': '進行中',
  'contextRequests.outcome.success': '成功',
  'contextRequests.outcome.error': '錯誤',
  'contextRequests.outcome.cancelled': '已取消',
  'contextRequests.kind.system_instruction': '系統指令',
  'contextRequests.kind.tool_declarations': '工具宣告',
  'contextRequests.kind.system_context': '系統上下文',
  'contextRequests.kind.compaction_summary': '壓縮摘要',
  'contextRequests.kind.compaction_bridge': '壓縮銜接',
  'contextRequests.kind.user_message': '使用者訊息',
  'contextRequests.kind.assistant_message': '助手回覆',
  'contextRequests.kind.hidden_reasoning': '隱藏推理',
  'contextRequests.kind.tool_call': '工具呼叫',
  'contextRequests.kind.tool_result': '工具結果',
  'contextRequests.kind.media_attachment': '媒體附件',
  'contextRequests.kind.other_omitted': '其他項目',
  'contextRequests.omitted.internal_instruction': '內部指令已隱藏',
  'contextRequests.omitted.hidden_reasoning': '隱藏推理已省略',
  'contextRequests.omitted.raw_tool_payload': '工具原始負載已隱藏',
  'contextRequests.omitted.binary_media': '二進位資料已隱藏',
  'contextRequests.omitted.unclassified_part': '未分類內容已隱藏',
  'contextRequests.badgeRedacted': '已遮罩',
  'contextRequests.badgeTruncated': '已截斷',
  'contextRequests.toolDeclSummary': (v) =>
    `${v?.count ?? 0} 個工具：${v?.names ?? ''}`,
  'contextRequests.toolCallKeys': (v) => `參數鍵：${v?.keys ?? '無'}`,
  'contextRequests.toolResultStatus': (v) => `結果：${v?.status ?? '未知'}`,
  'contextRequests.mediaMime': (v) => `類型：${v?.mime ?? ''}`,
  'contextRequests.diffNeedTwo':
    '本次工作階段至少採集 2 次實際請求後才可比對變化。',
  'contextRequests.diffFrom': '基準請求',
  'contextRequests.diffTo': '目標請求',
  'contextRequests.diffAdded': (v) => `+${v?.count ?? 0} 新增`,
  'contextRequests.diffRemoved': (v) => `-${v?.count ?? 0} 移除`,
  'contextRequests.diffModified': (v) => `~${v?.count ?? 0} 變更`,
  'contextRequests.diffUnchanged': (v) => `${v?.count ?? 0} 保留`,
  'contextRequests.diffPromptDelta': (v) => `實測輸入 Δ ${v?.delta ?? ''}`,
  'contextRequests.diffEstimatedDelta': (v) => `估算 Δ ${v?.delta ?? ''}`,
  'contextRequests.filterAll': '全部',
  'contextRequests.filterChanged': '僅變更',
  'contextRequests.filterAdded': '新增',
  'contextRequests.filterRemoved': '移除',
  'contextRequests.locatePrev': '上一處變更',
  'contextRequests.locateNext': '下一處變更',
  'contextRequests.locatePosition': (v) =>
    `${v?.current ?? 0}/${v?.total ?? 0}`,
  'contextRequests.noDiffMatches': '目前篩選條件下沒有符合項目。',
  'contextRequests.changeBadge.added': '新增',
  'contextRequests.changeBadge.removed': '移除',
  'contextRequests.changeBadge.modified': '變更',
  'contextRequests.changeBadge.unchanged': '保留',
  'contextRequests.compressionEmpty': '開啟採集後尚未觀察到上下文壓縮事件。',
  'contextRequests.compressionSummary': (v) =>
    `壓縮 #${v?.id ?? 0} · ${v?.before ?? '—'} → ${v?.after ?? '—'}`,
  'contextRequests.compressionCompareAction': '比對壓縮前後請求',
  'contextRequests.compressionStatus.ready': (v) =>
    `真實證據就緒：請求 #${v?.before ?? '?'} → 請求 #${v?.after ?? '?'}`,
  'contextRequests.compressionStatus.awaiting_after_request': (v) =>
    `已記錄壓縮前請求（#${v?.before ?? '?'}），傳送下一則訊息後即可完成壓縮前後真實比對。`,
  'contextRequests.compressionStatus.missing_before_request':
    '本次壓縮發生前尚未採集到請求，缺少壓縮前實際請求快照。',
  'contextRequests.compressionStatus.before_evicted':
    '壓縮前請求已因記憶體上限被淘汰，無法進行前後比對。',
  'contextRequests.compressionStatus.after_evicted':
    '壓縮後請求已因記憶體上限被淘汰，無法進行前後比對。',
  'contextRequests.trigger.manual': '手動觸發',
  'contextRequests.trigger.token_limit': '自動（Token 上限）',
  'contextRequests.trigger.image_overflow': '自動（圖片上限）',
  'contextRequests.trigger.payload_overflow': '自動（請求體上限）',
};

export const CONTEXT_REQUEST_MESSAGES_RU: Record<string, MessageEntry> = {
  'contextRequests.sectionTitle': 'Фактические запросы к модели',
  'contextRequests.statusOff': 'Выкл.',
  'contextRequests.statusUnavailable': 'Недоступно',
  'contextRequests.statusCount': (v) => `Записано: ${v?.count ?? 0}`,
  'contextRequests.unavailableBody':
    'Инспектор фактических запросов доступен только в активных локальных сессиях доверенных рабочих областей. История чата никогда не выдаётся за фактические запросы.',
  'contextRequests.untrustedBody':
    'Инспектор фактических запросов недоступен, пока рабочая область не отмечена как доверенная.',
  'contextRequests.loadError': 'Не удалось загрузить фактические запросы.',
  'contextRequests.optInNotice':
    'Отключено по умолчанию. При включении хранит до 12 очищенных запросов только в памяти текущей сессии (без записи на диск и без вызовов модели). Системные инструкции, скрытые рассуждения, заголовки, секреты и сырые данные инструментов скрыты. Выключение или закрытие сессии очищает память.',
  'contextRequests.enableCapture': 'Включить запись для сессии',
  'contextRequests.stopAndClear': 'Остановить и очистить',
  'contextRequests.clearCaptured': 'Очистить',
  'contextRequests.refresh': 'Обновить',
  'contextRequests.captureActiveSummary': (v) =>
    `Запись включена · ${v?.count ?? 0}/${v?.max ?? 12} в памяти`,
  'contextRequests.truncatedNote':
    'Старые запросы вытеснены ограничением памяти.',
  'contextRequests.emptyAfterEnable':
    'Запись включена. Отправьте сообщение, чтобы увидеть порядок безопасных фрагментов фактического запроса; прошлые сообщения не подставляются.',
  'contextRequests.boundaryNote':
    'Только структура до кодирования: настройки, затем части по порядку. Роль пользователя может включать автоматически добавленный контекст.',
  'contextRequests.tabSequence': 'Порядок',
  'contextRequests.tabDiff': 'Сравнение',
  'contextRequests.tabCompression': 'Сжатие',
  'contextRequests.requestOption': (v) =>
    `#${v?.seq ?? 0} · ${v?.time ?? ''} · ${v?.tokens ?? ''}`,
  'contextRequests.requestMetaModel': (v) => `Модель: ${v?.model ?? '—'}`,
  'contextRequests.requestMetaReported': (v) =>
    `Вход (API): ${v?.prompt ?? '—'}`,
  'contextRequests.requestMetaCached': (v) => `Кэш: ${v?.cached ?? '0'}`,
  'contextRequests.requestMetaEstimated': (v) => `Оценка: ~${v?.tokens ?? '0'}`,
  'contextRequests.requestMetaOmitted': (v) =>
    `${v?.count ?? 0} скрыто/метаданные`,
  'contextRequests.requestMetaRedacted': (v) => `${v?.count ?? 0} очищено`,
  'contextRequests.entriesTruncated': (v) =>
    `Показаны первые ${v?.shown ?? 0} из ${v?.total ?? 0} элементов.`,
  'contextRequests.outcome.in_flight': 'Выполняется',
  'contextRequests.outcome.success': 'OK',
  'contextRequests.outcome.error': 'Ошибка',
  'contextRequests.outcome.cancelled': 'Отменено',
  'contextRequests.kind.system_instruction': 'Системные инструкции',
  'contextRequests.kind.tool_declarations': 'Объявления инструментов',
  'contextRequests.kind.system_context': 'Системный контекст',
  'contextRequests.kind.compaction_summary': 'Сводка сжатия',
  'contextRequests.kind.compaction_bridge': 'Переход после сжатия',
  'contextRequests.kind.user_message': 'Сообщение пользователя',
  'contextRequests.kind.assistant_message': 'Ответ ассистента',
  'contextRequests.kind.hidden_reasoning': 'Скрытые рассуждения',
  'contextRequests.kind.tool_call': 'Вызов инструмента',
  'contextRequests.kind.tool_result': 'Результат инструмента',
  'contextRequests.kind.media_attachment': 'Медиавложение',
  'contextRequests.kind.other_omitted': 'Прочий элемент',
  'contextRequests.omitted.internal_instruction':
    'Внутренние инструкции скрыты',
  'contextRequests.omitted.hidden_reasoning': 'Скрытые рассуждения опущены',
  'contextRequests.omitted.raw_tool_payload': 'Сырые данные инструмента скрыты',
  'contextRequests.omitted.binary_media': 'Бинарные данные скрыты',
  'contextRequests.omitted.unclassified_part':
    'Неклассифицированный фрагмент скрыт',
  'contextRequests.badgeRedacted': 'Очищено',
  'contextRequests.badgeTruncated': 'Сокращено',
  'contextRequests.toolDeclSummary': (v) =>
    `Инструменты (${v?.count ?? 0}): ${v?.names ?? ''}`,
  'contextRequests.toolCallKeys': (v) => `Ключи: ${v?.keys ?? 'нет'}`,
  'contextRequests.toolResultStatus': (v) =>
    `Статус: ${v?.status ?? 'неизвестно'}`,
  'contextRequests.mediaMime': (v) => `MIME: ${v?.mime ?? ''}`,
  'contextRequests.diffNeedTwo':
    'Для сравнения запишите не менее 2 фактических запросов в этой сессии.',
  'contextRequests.diffFrom': 'Базовый',
  'contextRequests.diffTo': 'Целевой',
  'contextRequests.diffAdded': (v) => `+${v?.count ?? 0} добавлено`,
  'contextRequests.diffRemoved': (v) => `-${v?.count ?? 0} удалено`,
  'contextRequests.diffModified': (v) => `~${v?.count ?? 0} изменено`,
  'contextRequests.diffUnchanged': (v) => `${v?.count ?? 0} сохранено`,
  'contextRequests.diffPromptDelta': (v) => `Вход Δ ${v?.delta ?? ''}`,
  'contextRequests.diffEstimatedDelta': (v) => `Оценка Δ ${v?.delta ?? ''}`,
  'contextRequests.filterAll': 'Все',
  'contextRequests.filterChanged': 'Изменения',
  'contextRequests.filterAdded': 'Добавленные',
  'contextRequests.filterRemoved': 'Удалённые',
  'contextRequests.locatePrev': 'Предыдущее изменение',
  'contextRequests.locateNext': 'Следующее изменение',
  'contextRequests.locatePosition': (v) =>
    `${v?.current ?? 0}/${v?.total ?? 0}`,
  'contextRequests.noDiffMatches': 'Нет элементов по выбранному фильтру.',
  'contextRequests.changeBadge.added': 'Добавлено',
  'contextRequests.changeBadge.removed': 'Удалено',
  'contextRequests.changeBadge.modified': 'Изменено',
  'contextRequests.changeBadge.unchanged': 'Без изм.',
  'contextRequests.compressionEmpty':
    'За время записи события сжатия контекста не происходили.',
  'contextRequests.compressionSummary': (v) =>
    `Сжатие #${v?.id ?? 0} · ${v?.before ?? '—'} → ${v?.after ?? '—'}`,
  'contextRequests.compressionCompareAction': 'Сравнить до и после',
  'contextRequests.compressionStatus.ready': (v) =>
    `Данные готовы: запрос #${v?.before ?? '?'} → запрос #${v?.after ?? '?'}`,
  'contextRequests.compressionStatus.awaiting_after_request': (v) =>
    `Записан запрос до сжатия (#${v?.before ?? '?'}). Отправьте сообщение для захвата первого запроса после сжатия.`,
  'contextRequests.compressionStatus.missing_before_request':
    'Сжатие произошло до захвата первого запроса; снимок до сжатия недоступен.',
  'contextRequests.compressionStatus.before_evicted':
    'Запрос до сжатия вытеснен лимитом памяти; сравнение невозможно.',
  'contextRequests.compressionStatus.after_evicted':
    'Запрос после сжатия вытеснен лимитом памяти; сравнение невозможно.',
  'contextRequests.trigger.manual': 'Вручную',
  'contextRequests.trigger.token_limit': 'Авто (лимит токенов)',
  'contextRequests.trigger.image_overflow': 'Авто (лимит изображений)',
  'contextRequests.trigger.payload_overflow': 'Авто (лимит размера)',
};

export const CONTEXT_REQUEST_MESSAGES_AR: Record<string, MessageEntry> = {
  'contextRequests.sectionTitle': 'طلبات النموذج الفعلية',
  'contextRequests.statusOff': 'متوقف',
  'contextRequests.statusUnavailable': 'غير متاح',
  'contextRequests.statusCount': (v) => `${v?.count ?? 0} مسجّل`,
  'contextRequests.unavailableBody':
    'فحص طلبات النموذج الفعلية متاح فقط لجلسات الخادم المحلي النشطة في مساحات العمل الموثوقة. لا يُعرض سجل المحادثة أبداً كطلبات فعلية.',
  'contextRequests.untrustedBody':
    'فحص طلبات النموذج الفعلية غير متاح حتى تصبح مساحة العمل موثوقة.',
  'contextRequests.loadError': 'تعذر تحميل طلبات النموذج الفعلية.',
  'contextRequests.optInNotice':
    'متوقف افتراضياً. عند التفعيل يحتفظ بما يصل إلى 12 طلباً فعلياً منقّحاً في ذاكرة هذه الجلسة فقط (دون حفظ على القرص ودون استدعاء النموذج). تُخفى تعليمات النظام والتفكير المخفي والترويسات والأسرار وحمولات الأدوات الخام. الإيقاف أو إغلاق الجلسة يمسح الذاكرة فوراً.',
  'contextRequests.enableCapture': 'تفعيل الالتقاط لهذه الجلسة',
  'contextRequests.stopAndClear': 'إيقاف ومسح',
  'contextRequests.clearCaptured': 'مسح',
  'contextRequests.refresh': 'تحديث',
  'contextRequests.captureActiveSummary': (v) =>
    `الالتقاط مفعّل · ${v?.count ?? 0}/${v?.max ?? 12} في الذاكرة`,
  'contextRequests.truncatedNote': 'تم إزالة أقدم الطلبات بسبب حد الذاكرة.',
  'contextRequests.emptyAfterEnable':
    'الالتقاط مفعّل لهذه الجلسة. أرسل رسالة لمعاينة الترتيب الآمن للطلب الفعلي؛ لا يتم ملء الرسائل السابقة من السجل.',
  'contextRequests.boundaryNote':
    'البنية فقط قبل الترميز: الإعدادات ثم الأجزاء بالترتيب. قد يتضمن دور المستخدم سياقاً آلياً.',
  'contextRequests.tabSequence': 'الترتيب',
  'contextRequests.tabDiff': 'مقارنة',
  'contextRequests.tabCompression': 'الضغط',
  'contextRequests.requestOption': (v) =>
    `#${v?.seq ?? 0} · ${v?.time ?? ''} · ${v?.tokens ?? ''}`,
  'contextRequests.requestMetaModel': (v) => `النموذج: ${v?.model ?? '—'}`,
  'contextRequests.requestMetaReported': (v) => `المدخلات: ${v?.prompt ?? '—'}`,
  'contextRequests.requestMetaCached': (v) => `مخبأ: ${v?.cached ?? '0'}`,
  'contextRequests.requestMetaEstimated': (v) =>
    `التقدير: ~${v?.tokens ?? '0'}`,
  'contextRequests.requestMetaOmitted': (v) =>
    `${v?.count ?? 0} مخفي/بيانات وصفية`,
  'contextRequests.requestMetaRedacted': (v) => `${v?.count ?? 0} منقّح`,
  'contextRequests.entriesTruncated': (v) =>
    `عرض أول ${v?.shown ?? 0} من ${v?.total ?? 0} عنصر.`,
  'contextRequests.outcome.in_flight': 'قيد التنفيذ',
  'contextRequests.outcome.success': 'ناجح',
  'contextRequests.outcome.error': 'خطأ',
  'contextRequests.outcome.cancelled': 'ملغى',
  'contextRequests.kind.system_instruction': 'تعليمات النظام',
  'contextRequests.kind.tool_declarations': 'تعريفات الأدوات',
  'contextRequests.kind.system_context': 'سياق النظام',
  'contextRequests.kind.compaction_summary': 'ملخص الضغط',
  'contextRequests.kind.compaction_bridge': 'جسر الضغط',
  'contextRequests.kind.user_message': 'رسالة المستخدم',
  'contextRequests.kind.assistant_message': 'رد المساعد',
  'contextRequests.kind.hidden_reasoning': 'تفكير مخفي',
  'contextRequests.kind.tool_call': 'استدعاء أداة',
  'contextRequests.kind.tool_result': 'نتيجة أداة',
  'contextRequests.kind.media_attachment': 'مرفق وسائط',
  'contextRequests.kind.other_omitted': 'عنصر آخر',
  'contextRequests.omitted.internal_instruction': 'التعليمات الداخلية مخفية',
  'contextRequests.omitted.hidden_reasoning': 'التفكير المخفي محذوف',
  'contextRequests.omitted.raw_tool_payload': 'حمولة الأداة الخام مخفية',
  'contextRequests.omitted.binary_media': 'البيانات الثنائية مخفية',
  'contextRequests.omitted.unclassified_part': 'محتوى غير مصنف مخفي',
  'contextRequests.badgeRedacted': 'منقّح',
  'contextRequests.badgeTruncated': 'مقتطع',
  'contextRequests.toolDeclSummary': (v) =>
    `${v?.count ?? 0} أدوات: ${v?.names ?? ''}`,
  'contextRequests.toolCallKeys': (v) => `المفاتيح: ${v?.keys ?? 'لا يوجد'}`,
  'contextRequests.toolResultStatus': (v) =>
    `الحالة: ${v?.status ?? 'غير معروف'}`,
  'contextRequests.mediaMime': (v) => `النوع: ${v?.mime ?? ''}`,
  'contextRequests.diffNeedTwo':
    'التقط طلبين فعليين على الأقل في هذه الجلسة لمقارنة التغييرات.',
  'contextRequests.diffFrom': 'من',
  'contextRequests.diffTo': 'إلى',
  'contextRequests.diffAdded': (v) => `+${v?.count ?? 0} مضاف`,
  'contextRequests.diffRemoved': (v) => `-${v?.count ?? 0} محذوف`,
  'contextRequests.diffModified': (v) => `~${v?.count ?? 0} معدل`,
  'contextRequests.diffUnchanged': (v) => `${v?.count ?? 0} باقٍ`,
  'contextRequests.diffPromptDelta': (v) => `فرق المدخلات ${v?.delta ?? ''}`,
  'contextRequests.diffEstimatedDelta': (v) => `الفرق المقدر ${v?.delta ?? ''}`,
  'contextRequests.filterAll': 'الكل',
  'contextRequests.filterChanged': 'المتغيرة',
  'contextRequests.filterAdded': 'المضافة',
  'contextRequests.filterRemoved': 'المحذوفة',
  'contextRequests.locatePrev': 'التغيير السابق',
  'contextRequests.locateNext': 'التغيير التالي',
  'contextRequests.locatePosition': (v) =>
    `${v?.current ?? 0}/${v?.total ?? 0}`,
  'contextRequests.noDiffMatches': 'لا توجد عناصر تطابق هذا الفلتر.',
  'contextRequests.changeBadge.added': 'مضاف',
  'contextRequests.changeBadge.removed': 'محذوف',
  'contextRequests.changeBadge.modified': 'معدل',
  'contextRequests.changeBadge.unchanged': 'باقٍ',
  'contextRequests.compressionEmpty':
    'لم تُرصد أحداث ضغط للسياق أثناء تفعيل الالتقاط.',
  'contextRequests.compressionSummary': (v) =>
    `ضغط #${v?.id ?? 0} · ${v?.before ?? '—'} ← ${v?.after ?? '—'}`,
  'contextRequests.compressionCompareAction': 'مقارنة قبل وبعد الضغط',
  'contextRequests.compressionStatus.ready': (v) =>
    `الأدلة جاهزة: الطلب #${v?.before ?? '?'} ← الطلب #${v?.after ?? '?'}`,
  'contextRequests.compressionStatus.awaiting_after_request': (v) =>
    `تم التقاط طلب قبل الضغط (#${v?.before ?? '?'}). أرسل رسالة لالتقاط أول طلب بعد الضغط.`,
  'contextRequests.compressionStatus.missing_before_request':
    'حدث الضغط قبل التقاط أي طلب في هذه الجلسة؛ لا تتوفر لقطة ما قبل الضغط.',
  'contextRequests.compressionStatus.before_evicted':
    'تم إزالة طلب ما قبل الضغط بسبب حد الذاكرة؛ تعذر إجراء المقارنة.',
  'contextRequests.compressionStatus.after_evicted':
    'تم إزالة طلب ما بعد الضغط بسبب حد الذاكرة؛ تعذر إجراء المقارنة.',
  'contextRequests.trigger.manual': 'يدوي',
  'contextRequests.trigger.token_limit': 'تلقائي (حد الرموز)',
  'contextRequests.trigger.image_overflow': 'تلقائي (حد الصور)',
  'contextRequests.trigger.payload_overflow': 'تلقائي (حد الحمولة)',
};
