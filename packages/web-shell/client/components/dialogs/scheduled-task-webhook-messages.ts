/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

type MessageEntry =
  | string
  | ((vars?: Record<string, string | number>) => string);

export const SCHEDULED_TASK_WEBHOOK_MESSAGES_EN: Record<string, MessageEntry> =
  {
    'scheduledTasks.templates.label': 'Start from a template',
    'scheduledTasks.templates.hint':
      'Pre-fill prompt and schedule — edit freely before creating.',
    'scheduledTasks.templates.dailyPrPatrol.title': 'Daily PR patrol',
    'scheduledTasks.templates.dailyPrPatrol.summary':
      'Every day 09:00 · CI failures, PR comments & conflicts',
    'scheduledTasks.templates.dailyPrPatrol.name': 'Daily PR patrol',
    'scheduledTasks.templates.dailyPrPatrol.prompt':
      'Inspect open pull requests in this repository. Summarize failing CI checks, unresolved review threads, and merge conflicts ordered by urgency, with concrete next steps for each PR.',
    'scheduledTasks.templates.dependencyAudit.title':
      'Dependency security audit',
    'scheduledTasks.templates.dependencyAudit.summary':
      'Mondays 09:30 · Advisories, outdated packages & lockfile',
    'scheduledTasks.templates.dependencyAudit.name':
      'Dependency security audit',
    'scheduledTasks.templates.dependencyAudit.prompt':
      'Audit project dependencies for known security advisories, high-risk outdated packages, and lockfile drift. Produce a prioritized upgrade checklist with breaking-change notes.',
    'scheduledTasks.templates.docsDrift.title': 'Docs drift check',
    'scheduledTasks.templates.docsDrift.summary':
      'Wednesdays 10:00 · Compare recent code changes with docs',
    'scheduledTasks.templates.docsDrift.name': 'Docs drift check',
    'scheduledTasks.templates.docsDrift.prompt':
      'Compare commits merged over the past 7 days against README, configuration docs, and design docs. List stale instructions, missing flags, and exact files that need updates.',
    'scheduledTasks.templates.weeklySummary.title': 'Weekly progress digest',
    'scheduledTasks.templates.weeklySummary.summary':
      'Fridays 17:00 · Merged work, blockers & next week',
    'scheduledTasks.templates.weeklySummary.name': 'Weekly progress digest',
    'scheduledTasks.templates.weeklySummary.prompt':
      'Summarize pull requests merged this week, key engineering milestones, open risks or blockers, and proposed priorities for next week into a concise status digest.',

    'scheduledTasks.webhook.action': 'Webhook',
    'scheduledTasks.webhook.badgeEnabled': 'Webhook on',
    'scheduledTasks.webhook.badgePaused': 'Webhook paused',
    'scheduledTasks.webhook.dialogTitle': 'External webhook trigger',
    'scheduledTasks.webhook.dialogSubtitle':
      'Trigger this task from external systems with per-task credentials and payload filtering.',
    'scheduledTasks.webhook.tabConfig': 'Configuration',
    'scheduledTasks.webhook.tabDeliveries': 'Deliveries',
    'scheduledTasks.webhook.tabDeliveriesCount': (v) =>
      `Deliveries (${v?.['count'] ?? 0})`,
    'scheduledTasks.webhook.loading': 'Loading webhook configuration…',
    'scheduledTasks.webhook.enableLabel': 'Enable webhook trigger',
    'scheduledTasks.webhook.enableHint':
      'Accept authenticated external HTTP POST requests without exposing your daemon operator token.',
    'scheduledTasks.webhook.unboundWarning':
      'This task has no bound session yet. Save or bind a dedicated session before external triggers can dispatch runs.',
    'scheduledTasks.webhook.oneShotWarning':
      'One-shot tasks cannot use webhook triggers. Convert this task to recurring first.',
    'scheduledTasks.webhook.endpointLabel': 'Trigger URL',
    'scheduledTasks.webhook.copyUrl': 'Copy URL',
    'scheduledTasks.webhook.copied': 'Copied',
    'scheduledTasks.webhook.copyFailed': 'Copy failed',
    'scheduledTasks.webhook.authModeLabel': 'Authentication',
    'scheduledTasks.webhook.authMode.bearer':
      'Bearer token (Authorization: Bearer or X-Qwen-Webhook-Secret)',
    'scheduledTasks.webhook.authMode.hmac_sha256':
      'HMAC-SHA256 signature (X-Qwen-Signature-256 / X-Hub-Signature-256)',
    'scheduledTasks.webhook.secretLabel': 'Webhook secret',
    'scheduledTasks.webhook.secretNotCreated':
      'A high-entropy secret will be generated when you save.',
    'scheduledTasks.webhook.secretOnceBanner':
      'Copy this secret now — it will not be shown again.',
    'scheduledTasks.webhook.copySecret': 'Copy secret',
    'scheduledTasks.webhook.copyCurl': 'Copy cURL example',
    'scheduledTasks.webhook.rotateSecret': 'Rotate secret',
    'scheduledTasks.webhook.rotateConfirm':
      'Rotate now? Existing callers will fail until updated.',
    'scheduledTasks.webhook.confirmRotate': 'Confirm rotate',
    'scheduledTasks.webhook.rotating': 'Rotating…',
    'scheduledTasks.webhook.filterSection': 'Event & payload filter',
    'scheduledTasks.webhook.eventTypesLabel': 'Allowed event types (optional)',
    'scheduledTasks.webhook.eventTypesPlaceholder':
      'e.g. pull_request, push, workflow_run',
    'scheduledTasks.webhook.eventTypesHint':
      'Comma-separated event names matched against X-Qwen-Event, X-GitHub-Event, or body.event. Leave empty to accept all events.',
    'scheduledTasks.webhook.filterModeLabel': 'Payload conditions match',
    'scheduledTasks.webhook.filterMode.all': 'All conditions (AND)',
    'scheduledTasks.webhook.filterMode.any': 'Any condition (OR)',
    'scheduledTasks.webhook.addCondition': 'Add condition',
    'scheduledTasks.webhook.removeCondition': 'Remove condition',
    'scheduledTasks.webhook.conditionPathPlaceholder':
      'Field path (e.g. pull_request.base.ref)',
    'scheduledTasks.webhook.conditionValuePlaceholder': 'Expected value',
    'scheduledTasks.webhook.conditionInPlaceholder':
      'Comma-separated values (e.g. opened, reopened)',
    'scheduledTasks.webhook.op.equals': 'equals',
    'scheduledTasks.webhook.op.not_equals': 'not equals',
    'scheduledTasks.webhook.op.contains': 'contains',
    'scheduledTasks.webhook.op.starts_with': 'starts with',
    'scheduledTasks.webhook.op.ends_with': 'ends with',
    'scheduledTasks.webhook.op.exists': 'exists',
    'scheduledTasks.webhook.op.not_exists': 'not exists',
    'scheduledTasks.webhook.op.in': 'in list',
    'scheduledTasks.webhook.remove': 'Remove webhook',
    'scheduledTasks.webhook.removeConfirm':
      'Delete this webhook trigger and its delivery history?',
    'scheduledTasks.webhook.confirmRemove': 'Confirm remove',
    'scheduledTasks.webhook.removing': 'Removing…',
    'scheduledTasks.webhook.save': 'Save webhook',
    'scheduledTasks.webhook.saving': 'Saving…',
    'scheduledTasks.webhook.deliveriesRefresh': 'Refresh',
    'scheduledTasks.webhook.deliveriesLoading': 'Loading deliveries…',
    'scheduledTasks.webhook.deliveriesEmpty':
      'No webhook deliveries recorded yet.',
    'scheduledTasks.webhook.deliveriesHint':
      'Shows up to 50 recent authenticated deliveries with sensitive headers and payload fields redacted.',
    'scheduledTasks.webhook.status.triggered': 'Triggered',
    'scheduledTasks.webhook.status.filtered': 'Filtered',
    'scheduledTasks.webhook.status.rate_limited': 'Rate limited',
    'scheduledTasks.webhook.status.concurrency_limited': 'Busy',
    'scheduledTasks.webhook.status.disabled': 'Disabled',
    'scheduledTasks.webhook.status.failed': 'Failed',
    'scheduledTasks.webhook.eventUnspecified': 'generic event',
    'scheduledTasks.webhook.showPayload': 'Payload preview',
    'scheduledTasks.webhook.hidePayload': 'Hide preview',
    'scheduledTasks.webhook.openSession': 'Open session',
    'scheduledTasks.webhook.error.loadFailed':
      'Failed to load webhook configuration.',
    'scheduledTasks.webhook.retryLoad': 'Retry',
    'scheduledTasks.webhook.error.saveFailed':
      'Failed to save webhook configuration.',
    'scheduledTasks.webhook.error.rotateFailed':
      'Failed to rotate webhook secret.',
    'scheduledTasks.webhook.error.deleteFailed':
      'Failed to remove webhook configuration.',
    'scheduledTasks.webhook.error.deliveriesFailed':
      'Failed to load webhook deliveries.',
    'scheduledTasks.webhook.error.emptyPath':
      'Every payload condition requires a field path.',
    'scheduledTasks.gate.unsupportedShort': 'Gate auto-trigger unsupported',
    'scheduledTasks.gate.unsupportedNotice':
      'Scheduled gate execution is not yet supported on this runtime. Automatic runs are paused without advancing the schedule; manual Run now still works.',
    'scheduledTasks.delivery.unsupportedNotice':
      'Channel delivery is not yet supported on this runtime. This task still runs on schedule, and results remain in the session without being sent to the channel.',
  };

export const SCHEDULED_TASK_WEBHOOK_MESSAGES_ZH: Record<string, MessageEntry> =
  {
    'scheduledTasks.templates.label': '从模板快速开始',
    'scheduledTasks.templates.hint':
      '一键填充提示词与推荐调度，创建前可自由修改。',
    'scheduledTasks.templates.dailyPrPatrol.title': '每日 PR 巡检',
    'scheduledTasks.templates.dailyPrPatrol.summary':
      '每天 09:00 · 检查 CI 报错、评审意见与冲突',
    'scheduledTasks.templates.dailyPrPatrol.name': '每日 PR 巡检',
    'scheduledTasks.templates.dailyPrPatrol.prompt':
      '检查当前仓库所有打开状态的 PR，按紧急程度汇总失败的 CI 检查、未解决的评审线程与合并冲突，并为每个 PR 给出明确下一步建议。',
    'scheduledTasks.templates.dependencyAudit.title': '依赖安全审计',
    'scheduledTasks.templates.dependencyAudit.summary':
      '每周一 09:30 · 安全公告、过时关键包与锁文件',
    'scheduledTasks.templates.dependencyAudit.name': '依赖安全审计',
    'scheduledTasks.templates.dependencyAudit.prompt':
      '审计当前项目依赖的已知安全公告、高风险过时包与锁文件漂移，输出按优先级排序的升级清单及破坏性变更提醒。',
    'scheduledTasks.templates.docsDrift.title': '文档漂移检查',
    'scheduledTasks.templates.docsDrift.summary':
      '每周三 10:00 · 核对近期代码变更与文档同步',
    'scheduledTasks.templates.docsDrift.name': '文档漂移检查',
    'scheduledTasks.templates.docsDrift.prompt':
      '对比过去 7 天合入的提交与 README、配置文档及设计文档，列出过期说明、缺失参数以及需要更新的具体文件。',
    'scheduledTasks.templates.weeklySummary.title': '周报汇总',
    'scheduledTasks.templates.weeklySummary.summary':
      '每周五 17:00 · 已合入进展、阻塞风险与下周计划',
    'scheduledTasks.templates.weeklySummary.name': '周报汇总',
    'scheduledTasks.templates.weeklySummary.prompt':
      '汇总本周已合入的 PR、关键工程进展、未决风险或阻塞项以及下周建议重点，整理为一份简洁的周报草稿。',

    'scheduledTasks.webhook.action': 'Webhook',
    'scheduledTasks.webhook.badgeEnabled': 'Webhook 已启用',
    'scheduledTasks.webhook.badgePaused': 'Webhook 已暂停',
    'scheduledTasks.webhook.dialogTitle': '外部 Webhook 触发器',
    'scheduledTasks.webhook.dialogSubtitle':
      '通过任务独立密钥与载荷过滤规则，从外部系统事件驱动此任务执行。',
    'scheduledTasks.webhook.tabConfig': '触发配置',
    'scheduledTasks.webhook.tabDeliveries': '投递日志',
    'scheduledTasks.webhook.tabDeliveriesCount': (v) =>
      `投递日志 (${v?.['count'] ?? 0})`,
    'scheduledTasks.webhook.loading': '正在加载 Webhook 配置…',
    'scheduledTasks.webhook.enableLabel': '启用 Webhook 触发',
    'scheduledTasks.webhook.enableHint':
      '接收经过独立鉴权的外部 HTTP POST 事件，无需暴露守护进程全局令牌。',
    'scheduledTasks.webhook.unboundWarning':
      '该任务尚未绑定专属会话，需先绑定会话后外部事件才能实际派发执行。',
    'scheduledTasks.webhook.oneShotWarning':
      '一次性任务不支持 Webhook 触发，请先将任务改为周期任务。',
    'scheduledTasks.webhook.endpointLabel': '触发地址 (URL)',
    'scheduledTasks.webhook.copyUrl': '复制地址',
    'scheduledTasks.webhook.copied': '已复制',
    'scheduledTasks.webhook.copyFailed': '复制失败',
    'scheduledTasks.webhook.authModeLabel': '鉴权方式',
    'scheduledTasks.webhook.authMode.bearer':
      'Bearer 令牌（Authorization: Bearer 或 X-Qwen-Webhook-Secret）',
    'scheduledTasks.webhook.authMode.hmac_sha256':
      'HMAC-SHA256 签名（X-Qwen-Signature-256 / X-Hub-Signature-256）',
    'scheduledTasks.webhook.secretLabel': 'Webhook 密钥',
    'scheduledTasks.webhook.secretNotCreated': '保存后将自动生成高熵随机密钥。',
    'scheduledTasks.webhook.secretOnceBanner':
      '请立即保存此密钥——关闭后将不再显示明文。',
    'scheduledTasks.webhook.copySecret': '复制密钥',
    'scheduledTasks.webhook.copyCurl': '复制 cURL 示例',
    'scheduledTasks.webhook.rotateSecret': '轮换密钥',
    'scheduledTasks.webhook.rotateConfirm':
      '确认立即轮换？旧密钥将立刻失效，外部调用方需同步更新。',
    'scheduledTasks.webhook.confirmRotate': '确认轮换',
    'scheduledTasks.webhook.rotating': '正在轮换…',
    'scheduledTasks.webhook.filterSection': '事件与载荷过滤',
    'scheduledTasks.webhook.eventTypesLabel': '允许的事件类型（可选）',
    'scheduledTasks.webhook.eventTypesPlaceholder':
      '例如 pull_request, push, workflow_run',
    'scheduledTasks.webhook.eventTypesHint':
      '以逗号分隔，匹配 X-Qwen-Event、X-GitHub-Event 或 body.event；留空则接收全部事件。',
    'scheduledTasks.webhook.filterModeLabel': '载荷条件匹配方式',
    'scheduledTasks.webhook.filterMode.all': '满足全部条件 (AND)',
    'scheduledTasks.webhook.filterMode.any': '满足任一条件 (OR)',
    'scheduledTasks.webhook.addCondition': '添加条件',
    'scheduledTasks.webhook.removeCondition': '移除条件',
    'scheduledTasks.webhook.conditionPathPlaceholder':
      '字段路径（如 pull_request.base.ref）',
    'scheduledTasks.webhook.conditionValuePlaceholder': '期望匹配值',
    'scheduledTasks.webhook.conditionInPlaceholder':
      '逗号分隔候选值（如 opened, reopened）',
    'scheduledTasks.webhook.op.equals': '等于',
    'scheduledTasks.webhook.op.not_equals': '不等于',
    'scheduledTasks.webhook.op.contains': '包含',
    'scheduledTasks.webhook.op.starts_with': '前缀为',
    'scheduledTasks.webhook.op.ends_with': '后缀为',
    'scheduledTasks.webhook.op.exists': '存在',
    'scheduledTasks.webhook.op.not_exists': '不存在',
    'scheduledTasks.webhook.op.in': '在列表中',
    'scheduledTasks.webhook.remove': '移除 Webhook',
    'scheduledTasks.webhook.removeConfirm':
      '确认删除此 Webhook 触发器及其近期投递日志？',
    'scheduledTasks.webhook.confirmRemove': '确认移除',
    'scheduledTasks.webhook.removing': '正在移除…',
    'scheduledTasks.webhook.save': '保存配置',
    'scheduledTasks.webhook.saving': '正在保存…',
    'scheduledTasks.webhook.deliveriesRefresh': '刷新',
    'scheduledTasks.webhook.deliveriesLoading': '正在加载投递日志…',
    'scheduledTasks.webhook.deliveriesEmpty': '暂无 Webhook 投递记录。',
    'scheduledTasks.webhook.deliveriesHint':
      '最多保留最近 50 条已鉴权投递记录，敏感请求头与载荷字段均已自动脱敏截断。',
    'scheduledTasks.webhook.status.triggered': '已触发',
    'scheduledTasks.webhook.status.filtered': '已过滤',
    'scheduledTasks.webhook.status.rate_limited': '已限流',
    'scheduledTasks.webhook.status.concurrency_limited': '并发受限',
    'scheduledTasks.webhook.status.disabled': '已禁用',
    'scheduledTasks.webhook.status.failed': '失败',
    'scheduledTasks.webhook.eventUnspecified': '通用事件',
    'scheduledTasks.webhook.showPayload': '载荷预览',
    'scheduledTasks.webhook.hidePayload': '收起预览',
    'scheduledTasks.webhook.openSession': '打开会话',
    'scheduledTasks.webhook.error.loadFailed': '加载 Webhook 配置失败。',
    'scheduledTasks.webhook.retryLoad': '重试',
    'scheduledTasks.webhook.error.saveFailed': '保存 Webhook 配置失败。',
    'scheduledTasks.webhook.error.rotateFailed': '轮换 Webhook 密钥失败。',
    'scheduledTasks.webhook.error.deleteFailed': '移除 Webhook 配置失败。',
    'scheduledTasks.webhook.error.deliveriesFailed':
      '加载 Webhook 投递日志失败。',
    'scheduledTasks.webhook.error.emptyPath':
      '每条载荷过滤条件都必须填写字段路径。',
    'scheduledTasks.gate.unsupportedShort': '暂不支持定时触发闸门任务',
    'scheduledTasks.gate.unsupportedNotice':
      '当前运行时暂不支持带 gate 的定时任务自动触发，定时调度已暂停且不会推进上次触发时间；仍可使用“立即运行”。',
    'scheduledTasks.delivery.unsupportedNotice':
      '当前运行时暂不支持渠道投递，任务仍会按计划运行，结果保留在会话中，不会发送到渠道。',
  };

export const SCHEDULED_TASK_WEBHOOK_MESSAGES_ZH_TW: Record<
  string,
  MessageEntry
> = {
  'scheduledTasks.templates.label': '從範本快速開始',
  'scheduledTasks.templates.hint':
    '一鍵填入提示詞與建議排程，建立前可自由編輯。',
  'scheduledTasks.templates.dailyPrPatrol.title': '每日 PR 巡檢',
  'scheduledTasks.templates.dailyPrPatrol.summary':
    '每天 09:00 · 檢查 CI 失敗、審查意見與衝突',
  'scheduledTasks.templates.dailyPrPatrol.name': '每日 PR 巡檢',
  'scheduledTasks.templates.dailyPrPatrol.prompt':
    '檢查目前儲存庫中所有開啟中的 PR，依緊急程度彙整失敗的 CI 檢查、未解決的審查討論與合併衝突，並為每個 PR 提供明確下一步建議。',
  'scheduledTasks.templates.dependencyAudit.title': '相依套件安全稽核',
  'scheduledTasks.templates.dependencyAudit.summary':
    '每週一 09:30 · 安全公告、過時套件與鎖定檔',
  'scheduledTasks.templates.dependencyAudit.name': '相依套件安全稽核',
  'scheduledTasks.templates.dependencyAudit.prompt':
    '稽核專案相依套件的已知安全公告、高風險過時套件與鎖定檔偏移，產出依優先順序排列的升級清單與破壞性變更說明。',
  'scheduledTasks.templates.docsDrift.title': '文件偏移檢查',
  'scheduledTasks.templates.docsDrift.summary':
    '每週三 10:00 · 比對近期程式碼變更與文件',
  'scheduledTasks.templates.docsDrift.name': '文件偏移檢查',
  'scheduledTasks.templates.docsDrift.prompt':
    '比對過去 7 天合併的提交與 README、設定文件及設計文件，列出過時說明、遺漏參數與需要同步更新的檔案。',
  'scheduledTasks.templates.weeklySummary.title': '每週進度彙報',
  'scheduledTasks.templates.weeklySummary.summary':
    '每週五 17:00 · 已合併成果、風險與下週重點',
  'scheduledTasks.templates.weeklySummary.name': '每週進度彙報',
  'scheduledTasks.templates.weeklySummary.prompt':
    '彙整本週已合併的 PR、主要工程進展、未決風險或阻塞項目及下週建議優先事項，整理成精簡的週報草稿。',

  'scheduledTasks.webhook.action': 'Webhook',
  'scheduledTasks.webhook.badgeEnabled': 'Webhook 已啟用',
  'scheduledTasks.webhook.badgePaused': 'Webhook 已暫停',
  'scheduledTasks.webhook.dialogTitle': '外部 Webhook 觸發器',
  'scheduledTasks.webhook.dialogSubtitle':
    '透過任務獨立金鑰與載荷篩選條件，由外部系統事件觸發此任務。',
  'scheduledTasks.webhook.tabConfig': '觸發設定',
  'scheduledTasks.webhook.tabDeliveries': '投遞紀錄',
  'scheduledTasks.webhook.tabDeliveriesCount': (v) =>
    `投遞紀錄 (${v?.['count'] ?? 0})`,
  'scheduledTasks.webhook.loading': '正在載入 Webhook 設定…',
  'scheduledTasks.webhook.enableLabel': '啟用 Webhook 觸發',
  'scheduledTasks.webhook.enableHint':
    '接收已驗證的外部 HTTP POST 請求，無需暴露背景服務主權杖。',
  'scheduledTasks.webhook.unboundWarning':
    '此任務尚未綁定專屬工作階段，需先綁定後外部事件才能實際派發執行。',
  'scheduledTasks.webhook.oneShotWarning':
    '一次性任務不支援 Webhook 觸發，請先將任務改為週期任務。',
  'scheduledTasks.webhook.endpointLabel': '觸發網址 (URL)',
  'scheduledTasks.webhook.copyUrl': '複製網址',
  'scheduledTasks.webhook.copied': '已複製',
  'scheduledTasks.webhook.copyFailed': '複製失敗',
  'scheduledTasks.webhook.authModeLabel': '驗證方式',
  'scheduledTasks.webhook.authMode.bearer':
    'Bearer 權杖（Authorization: Bearer 或 X-Qwen-Webhook-Secret）',
  'scheduledTasks.webhook.authMode.hmac_sha256':
    'HMAC-SHA256 簽章（X-Qwen-Signature-256 / X-Hub-Signature-256）',
  'scheduledTasks.webhook.secretLabel': 'Webhook 金鑰',
  'scheduledTasks.webhook.secretNotCreated': '儲存後將自動產生高熵隨機金鑰。',
  'scheduledTasks.webhook.secretOnceBanner':
    '請立即儲存此金鑰——關閉後將不再顯示明文。',
  'scheduledTasks.webhook.copySecret': '複製金鑰',
  'scheduledTasks.webhook.copyCurl': '複製 cURL 範例',
  'scheduledTasks.webhook.rotateSecret': '輪換金鑰',
  'scheduledTasks.webhook.rotateConfirm':
    '確認立即輪換？舊金鑰會立即失效，外部呼叫端需同步更新。',
  'scheduledTasks.webhook.confirmRotate': '確認輪換',
  'scheduledTasks.webhook.rotating': '正在輪換…',
  'scheduledTasks.webhook.filterSection': '事件與載荷篩選',
  'scheduledTasks.webhook.eventTypesLabel': '允許的事件類型（選填）',
  'scheduledTasks.webhook.eventTypesPlaceholder':
    '例如 pull_request, push, workflow_run',
  'scheduledTasks.webhook.eventTypesHint':
    '以逗號分隔，比對 X-Qwen-Event、X-GitHub-Event 或 body.event；留空則接收所有事件。',
  'scheduledTasks.webhook.filterModeLabel': '載荷條件比對方式',
  'scheduledTasks.webhook.filterMode.all': '符合全部條件 (AND)',
  'scheduledTasks.webhook.filterMode.any': '符合任一條件 (OR)',
  'scheduledTasks.webhook.addCondition': '新增條件',
  'scheduledTasks.webhook.removeCondition': '移除條件',
  'scheduledTasks.webhook.conditionPathPlaceholder':
    '欄位路徑（如 pull_request.base.ref）',
  'scheduledTasks.webhook.conditionValuePlaceholder': '預期比對值',
  'scheduledTasks.webhook.conditionInPlaceholder':
    '逗號分隔候選值（如 opened, reopened）',
  'scheduledTasks.webhook.op.equals': '等於',
  'scheduledTasks.webhook.op.not_equals': '不等於',
  'scheduledTasks.webhook.op.contains': '包含',
  'scheduledTasks.webhook.op.starts_with': '開頭為',
  'scheduledTasks.webhook.op.ends_with': '結尾為',
  'scheduledTasks.webhook.op.exists': '存在',
  'scheduledTasks.webhook.op.not_exists': '不存在',
  'scheduledTasks.webhook.op.in': '在清單中',
  'scheduledTasks.webhook.remove': '移除 Webhook',
  'scheduledTasks.webhook.removeConfirm':
    '確認刪除此 Webhook 觸發器與近期投遞紀錄？',
  'scheduledTasks.webhook.confirmRemove': '確認移除',
  'scheduledTasks.webhook.removing': '正在移除…',
  'scheduledTasks.webhook.save': '儲存設定',
  'scheduledTasks.webhook.saving': '正在儲存…',
  'scheduledTasks.webhook.deliveriesRefresh': '重新整理',
  'scheduledTasks.webhook.deliveriesLoading': '正在載入投遞紀錄…',
  'scheduledTasks.webhook.deliveriesEmpty': '尚無 Webhook 投遞紀錄。',
  'scheduledTasks.webhook.deliveriesHint':
    '最多保留最近 50 筆已驗證投遞紀錄，敏感標頭與載荷欄位皆已遮罩截斷。',
  'scheduledTasks.webhook.status.triggered': '已觸發',
  'scheduledTasks.webhook.status.filtered': '已篩選略過',
  'scheduledTasks.webhook.status.rate_limited': '已限流',
  'scheduledTasks.webhook.status.concurrency_limited': '併發上限',
  'scheduledTasks.webhook.status.disabled': '已停用',
  'scheduledTasks.webhook.status.failed': '失敗',
  'scheduledTasks.webhook.eventUnspecified': '一般事件',
  'scheduledTasks.webhook.showPayload': '載荷預覽',
  'scheduledTasks.webhook.hidePayload': '隱藏預覽',
  'scheduledTasks.webhook.openSession': '開啟工作階段',
  'scheduledTasks.webhook.error.loadFailed': '載入 Webhook 設定失敗。',
  'scheduledTasks.webhook.retryLoad': '重試',
  'scheduledTasks.webhook.error.saveFailed': '儲存 Webhook 設定失敗。',
  'scheduledTasks.webhook.error.rotateFailed': '輪換 Webhook 金鑰失敗。',
  'scheduledTasks.webhook.error.deleteFailed': '移除 Webhook 設定失敗。',
  'scheduledTasks.webhook.error.deliveriesFailed':
    '載入 Webhook 投遞紀錄失敗。',
  'scheduledTasks.webhook.error.emptyPath':
    '每條載荷篩選條件都必須填寫欄位路徑。',
  'scheduledTasks.gate.unsupportedShort': '暫不支援定時觸發閘門任務',
  'scheduledTasks.gate.unsupportedNotice':
    '目前執行階段暫不支援帶 gate 的定時任務自動觸發，定時排程已暫停且不會推進上次觸發時間；仍可使用「立即執行」。',
  'scheduledTasks.delivery.unsupportedNotice':
    '目前執行階段暫不支援頻道投遞，任務仍會按排程執行，結果保留在工作階段中，不會傳送到頻道。',
};

export const SCHEDULED_TASK_WEBHOOK_MESSAGES_RU: Record<string, MessageEntry> =
  {
    'scheduledTasks.templates.label': 'Быстрый старт по шаблону',
    'scheduledTasks.templates.hint':
      'Заполнит промпт и расписание — перед созданием можно отредактировать.',
    'scheduledTasks.templates.dailyPrPatrol.title': 'Ежедневный обход PR',
    'scheduledTasks.templates.dailyPrPatrol.summary':
      'Ежедневно в 09:00 · CI, комментарии и конфликты',
    'scheduledTasks.templates.dailyPrPatrol.name': 'Ежедневный обход PR',
    'scheduledTasks.templates.dailyPrPatrol.prompt':
      'Проверь открытые pull request в репозитории. Собери упавшие проверки CI, нерешённые треды ревью и конфликты слияния по приоритету с конкретными следующими шагами.',
    'scheduledTasks.templates.dependencyAudit.title':
      'Аудит безопасности зависимостей',
    'scheduledTasks.templates.dependencyAudit.summary':
      'Понедельник 09:30 · Уязвимости, устаревшие пакеты и lockfile',
    'scheduledTasks.templates.dependencyAudit.name':
      'Аудит безопасности зависимостей',
    'scheduledTasks.templates.dependencyAudit.prompt':
      'Проведи аудит зависимостей проекта на известные уязвимости, устаревшие пакеты и расхождения lockfile. Составь приоритетный список обновлений с заметками о несовместимых изменениях.',
    'scheduledTasks.templates.docsDrift.title':
      'Проверка расхождения документации',
    'scheduledTasks.templates.docsDrift.summary':
      'Среда 10:00 · Сверка недавних коммитов с документацией',
    'scheduledTasks.templates.docsDrift.name':
      'Проверка расхождения документации',
    'scheduledTasks.templates.docsDrift.prompt':
      'Сравни коммиты за последние 7 дней с README, документацией конфигурации и проектными документами. Перечисли устаревшие разделы и файлы, требующие обновления.',
    'scheduledTasks.templates.weeklySummary.title': 'Еженедельная сводка',
    'scheduledTasks.templates.weeklySummary.summary':
      'Пятница 17:00 · Итоги недели, блокеры и планы',
    'scheduledTasks.templates.weeklySummary.name': 'Еженедельная сводка',
    'scheduledTasks.templates.weeklySummary.prompt':
      'Собери сводку по влитым за неделю PR, ключевым результатам, открытым рискам и планам на следующую неделю в кратком формате.',

    'scheduledTasks.webhook.action': 'Вебхук',
    'scheduledTasks.webhook.badgeEnabled': 'Вебхук вкл.',
    'scheduledTasks.webhook.badgePaused': 'Вебхук на паузе',
    'scheduledTasks.webhook.dialogTitle': 'Внешний webhook-триггер',
    'scheduledTasks.webhook.dialogSubtitle':
      'Запускайте задачу внешними событиями с отдельным секретом и фильтрацией payload.',
    'scheduledTasks.webhook.tabConfig': 'Настройка',
    'scheduledTasks.webhook.tabDeliveries': 'Доставки',
    'scheduledTasks.webhook.tabDeliveriesCount': (v) =>
      `Доставки (${v?.['count'] ?? 0})`,
    'scheduledTasks.webhook.loading': 'Загрузка конфигурации вебхука…',
    'scheduledTasks.webhook.enableLabel': 'Включить webhook-триггер',
    'scheduledTasks.webhook.enableHint':
      'Принимает внешние HTTP POST с отдельной проверкой подлинности без раскрытия токена демона.',
    'scheduledTasks.webhook.unboundWarning':
      'У задачи пока нет привязанной сессии — привяжите её, чтобы внешние события могли запускать выполнение.',
    'scheduledTasks.webhook.oneShotWarning':
      'Однократные задачи не поддерживают веб-хуки. Сначала преобразуйте задачу в повторяющуюся.',
    'scheduledTasks.webhook.endpointLabel': 'URL триггера',
    'scheduledTasks.webhook.copyUrl': 'Копировать URL',
    'scheduledTasks.webhook.copied': 'Скопировано',
    'scheduledTasks.webhook.copyFailed': 'Ошибка копирования',
    'scheduledTasks.webhook.authModeLabel': 'Аутентификация',
    'scheduledTasks.webhook.authMode.bearer':
      'Bearer-токен (Authorization: Bearer или X-Qwen-Webhook-Secret)',
    'scheduledTasks.webhook.authMode.hmac_sha256':
      'Подпись HMAC-SHA256 (X-Qwen-Signature-256 / X-Hub-Signature-256)',
    'scheduledTasks.webhook.secretLabel': 'Секрет вебхука',
    'scheduledTasks.webhook.secretNotCreated':
      'Криптостойкий секрет будет создан автоматически после сохранения.',
    'scheduledTasks.webhook.secretOnceBanner':
      'Сохраните секрет сейчас — повторно он показан не будет.',
    'scheduledTasks.webhook.copySecret': 'Копировать секрет',
    'scheduledTasks.webhook.copyCurl': 'Копировать cURL',
    'scheduledTasks.webhook.rotateSecret': 'Обновить секрет',
    'scheduledTasks.webhook.rotateConfirm':
      'Обновить сейчас? Старый секрет перестанет действовать немедленно.',
    'scheduledTasks.webhook.confirmRotate': 'Подтвердить',
    'scheduledTasks.webhook.rotating': 'Обновление…',
    'scheduledTasks.webhook.filterSection': 'Фильтр событий и payload',
    'scheduledTasks.webhook.eventTypesLabel':
      'Разрешённые типы событий (необязательно)',
    'scheduledTasks.webhook.eventTypesPlaceholder':
      'напр. pull_request, push, workflow_run',
    'scheduledTasks.webhook.eventTypesHint':
      'Через запятую: сравнивается с X-Qwen-Event, X-GitHub-Event или body.event. Пустое поле принимает все события.',
    'scheduledTasks.webhook.filterModeLabel': 'Совпадение условий payload',
    'scheduledTasks.webhook.filterMode.all': 'Все условия (И)',
    'scheduledTasks.webhook.filterMode.any': 'Любое условие (ИЛИ)',
    'scheduledTasks.webhook.addCondition': 'Добавить условие',
    'scheduledTasks.webhook.removeCondition': 'Удалить условие',
    'scheduledTasks.webhook.conditionPathPlaceholder':
      'Путь к полю (напр. pull_request.base.ref)',
    'scheduledTasks.webhook.conditionValuePlaceholder': 'Ожидаемое значение',
    'scheduledTasks.webhook.conditionInPlaceholder':
      'Список через запятую (напр. opened, reopened)',
    'scheduledTasks.webhook.op.equals': 'равно',
    'scheduledTasks.webhook.op.not_equals': 'не равно',
    'scheduledTasks.webhook.op.contains': 'содержит',
    'scheduledTasks.webhook.op.starts_with': 'начинается с',
    'scheduledTasks.webhook.op.ends_with': 'заканчивается на',
    'scheduledTasks.webhook.op.exists': 'существует',
    'scheduledTasks.webhook.op.not_exists': 'отсутствует',
    'scheduledTasks.webhook.op.in': 'в списке',
    'scheduledTasks.webhook.remove': 'Удалить вебхук',
    'scheduledTasks.webhook.removeConfirm':
      'Удалить webhook-триггер и историю доставок?',
    'scheduledTasks.webhook.confirmRemove': 'Подтвердить удаление',
    'scheduledTasks.webhook.removing': 'Удаление…',
    'scheduledTasks.webhook.save': 'Сохранить',
    'scheduledTasks.webhook.saving': 'Сохранение…',
    'scheduledTasks.webhook.deliveriesRefresh': 'Обновить',
    'scheduledTasks.webhook.deliveriesLoading': 'Загрузка доставок…',
    'scheduledTasks.webhook.deliveriesEmpty': 'Доставок вебхука пока нет.',
    'scheduledTasks.webhook.deliveriesHint':
      'Хранится до 50 последних авторизованных доставок; секретные заголовки и поля скрыты.',
    'scheduledTasks.webhook.status.triggered': 'Запущено',
    'scheduledTasks.webhook.status.filtered': 'Отфильтровано',
    'scheduledTasks.webhook.status.rate_limited': 'Лимит частоты',
    'scheduledTasks.webhook.status.concurrency_limited': 'Занято',
    'scheduledTasks.webhook.status.disabled': 'Отключено',
    'scheduledTasks.webhook.status.failed': 'Ошибка',
    'scheduledTasks.webhook.eventUnspecified': 'общее событие',
    'scheduledTasks.webhook.showPayload': 'Предпросмотр payload',
    'scheduledTasks.webhook.hidePayload': 'Скрыть',
    'scheduledTasks.webhook.openSession': 'Открыть сессию',
    'scheduledTasks.webhook.error.loadFailed':
      'Не удалось загрузить конфигурацию вебхука.',
    'scheduledTasks.webhook.retryLoad': 'Повторить',
    'scheduledTasks.webhook.error.saveFailed':
      'Не удалось сохранить конфигурацию вебхука.',
    'scheduledTasks.webhook.error.rotateFailed':
      'Не удалось обновить секрет вебхука.',
    'scheduledTasks.webhook.error.deleteFailed':
      'Не удалось удалить конфигурацию вебхука.',
    'scheduledTasks.webhook.error.deliveriesFailed':
      'Не удалось загрузить журнал доставок.',
    'scheduledTasks.webhook.error.emptyPath':
      'Для каждого условия необходимо указать путь к полю.',
    'scheduledTasks.gate.unsupportedShort':
      'Автозапуск с гейтом не поддерживается',
    'scheduledTasks.gate.unsupportedNotice':
      'Автоматический запуск задач с гейтом пока не поддерживается в этой среде выполнения. Расписание приостановлено без сдвига; ручной запуск «Запустить сейчас» работает как обычно.',
    'scheduledTasks.delivery.unsupportedNotice':
      'Доставка в канал пока не поддерживается в этой среде выполнения. Задача выполняется по расписанию, а результат остаётся в сессии и не отправляется в канал.',
  };

export const SCHEDULED_TASK_WEBHOOK_MESSAGES_AR: Record<string, MessageEntry> =
  {
    'scheduledTasks.templates.label': 'ابدأ من قالب جاهز',
    'scheduledTasks.templates.hint':
      'يملأ الموجه والجدول المقترح تلقائيًا ويمكنك التعديل قبل الإنشاء.',
    'scheduledTasks.templates.dailyPrPatrol.title': 'فحص طلبات السحب اليومي',
    'scheduledTasks.templates.dailyPrPatrol.summary':
      'يوميًا 09:00 · فحوصات CI والتعليقات والتعارضات',
    'scheduledTasks.templates.dailyPrPatrol.name': 'فحص طلبات السحب اليومي',
    'scheduledTasks.templates.dailyPrPatrol.prompt':
      'افحص طلبات السحب المفتوحة في المستودع ولخّص إخفاقات CI ومناقشات المراجعة غير المحلولة وتعارضات الدمج حسب الأولوية مع الخطوات التالية.',
    'scheduledTasks.templates.dependencyAudit.title': 'تدقيق أمان الاعتماديات',
    'scheduledTasks.templates.dependencyAudit.summary':
      'الاثنين 09:30 · التنبيهات الأمنية والحزم القديمة',
    'scheduledTasks.templates.dependencyAudit.name': 'تدقيق أمان الاعتماديات',
    'scheduledTasks.templates.dependencyAudit.prompt':
      'دقّق اعتماديات المشروع بحثًا عن الثغرات المعروفة والحزم القديمة عالية المخاطر وانحراف ملف القفل، وقدّم قائمة ترقية مرتبة حسب الأولوية.',
    'scheduledTasks.templates.docsDrift.title': 'فحص انحراف الوثائق',
    'scheduledTasks.templates.docsDrift.summary':
      'الأربعاء 10:00 · مقارنة التعديلات الحديثة بالوثائق',
    'scheduledTasks.templates.docsDrift.name': 'فحص انحراف الوثائق',
    'scheduledTasks.templates.docsDrift.prompt':
      'قارن الالتزامات المدمجة خلال الأيام السبعة الماضية بملفات README ووثائق الإعداد والتصميم، وحدّد المقاطع القديمة والملفات التي تحتاج تحديثًا.',
    'scheduledTasks.templates.weeklySummary.title': 'ملخص التقدم الأسبوعي',
    'scheduledTasks.templates.weeklySummary.summary':
      'الجمعة 17:00 · المنجزات والعوائق وخطة الأسبوع القادم',
    'scheduledTasks.templates.weeklySummary.name': 'ملخص التقدم الأسبوعي',
    'scheduledTasks.templates.weeklySummary.prompt':
      'لخّص طلبات السحب المدمجة هذا الأسبوع وأبرز الإنجازات والمخاطر المفتوحة وأولويات الأسبوع القادم في تقرير موجز.',

    'scheduledTasks.webhook.action': 'Webhook',
    'scheduledTasks.webhook.badgeEnabled': 'Webhook مفعّل',
    'scheduledTasks.webhook.badgePaused': 'Webhook متوقف مؤقتًا',
    'scheduledTasks.webhook.dialogTitle': 'مشغّل Webhook خارجي',
    'scheduledTasks.webhook.dialogSubtitle':
      'شغّل هذه المهمة من الأنظمة الخارجية بمفتاح مستقل وتصفية للبيانات.',
    'scheduledTasks.webhook.tabConfig': 'الإعدادات',
    'scheduledTasks.webhook.tabDeliveries': 'سجل التسليم',
    'scheduledTasks.webhook.tabDeliveriesCount': (v) =>
      `سجل التسليم (${v?.['count'] ?? 0})`,
    'scheduledTasks.webhook.loading': 'جارٍ تحميل إعدادات Webhook…',
    'scheduledTasks.webhook.enableLabel': 'تفعيل مشغّل Webhook',
    'scheduledTasks.webhook.enableHint':
      'يستقبل طلبات HTTP POST خارجية مصادق عليها دون كشف رمز الخدمة الرئيسي.',
    'scheduledTasks.webhook.unboundWarning':
      'هذه المهمة غير مرتبطة بجلسة مخصصة بعد؛ اربطها أولًا ليتمكن المشغّل الخارجي من تنفيذها.',
    'scheduledTasks.webhook.oneShotWarning':
      'لا يمكن استخدام مشغلات webhook للمهام ذات التشغيل لمرة واحدة. حوّل المهمة إلى مهمة متكررة أولًا.',
    'scheduledTasks.webhook.endpointLabel': 'رابط التشغيل (URL)',
    'scheduledTasks.webhook.copyUrl': 'نسخ الرابط',
    'scheduledTasks.webhook.copied': 'تم النسخ',
    'scheduledTasks.webhook.copyFailed': 'فشل النسخ',
    'scheduledTasks.webhook.authModeLabel': 'طريقة المصادقة',
    'scheduledTasks.webhook.authMode.bearer':
      'رمز Bearer‏ (Authorization: Bearer أو X-Qwen-Webhook-Secret)',
    'scheduledTasks.webhook.authMode.hmac_sha256':
      'توقيع HMAC-SHA256‏ (X-Qwen-Signature-256 / X-Hub-Signature-256)',
    'scheduledTasks.webhook.secretLabel': 'مفتاح Webhook السري',
    'scheduledTasks.webhook.secretNotCreated':
      'سيتم إنشاء مفتاح سري قوي تلقائيًا عند الحفظ.',
    'scheduledTasks.webhook.secretOnceBanner':
      'احفظ هذا المفتاح الآن — لن يُعرض مرة أخرى بعد الإغلاق.',
    'scheduledTasks.webhook.copySecret': 'نسخ المفتاح',
    'scheduledTasks.webhook.copyCurl': 'نسخ مثال cURL',
    'scheduledTasks.webhook.rotateSecret': 'تدوير المفتاح',
    'scheduledTasks.webhook.rotateConfirm':
      'هل تريد التدوير الآن؟ سيتوقف المفتاح القديم فورًا.',
    'scheduledTasks.webhook.confirmRotate': 'تأكيد التدوير',
    'scheduledTasks.webhook.rotating': 'جارٍ التدوير…',
    'scheduledTasks.webhook.filterSection': 'تصفية الأحداث والحمولة',
    'scheduledTasks.webhook.eventTypesLabel':
      'أنواع الأحداث المسموحة (اختياري)',
    'scheduledTasks.webhook.eventTypesPlaceholder':
      'مثال: pull_request, push, workflow_run',
    'scheduledTasks.webhook.eventTypesHint':
      'مفصولة بفواصل لمطابقة X-Qwen-Event أو X-GitHub-Event أو body.event؛ اتركها فارغة لقبول جميع الأحداث.',
    'scheduledTasks.webhook.filterModeLabel': 'مطابقة شروط الحمولة',
    'scheduledTasks.webhook.filterMode.all': 'جميع الشروط (AND)',
    'scheduledTasks.webhook.filterMode.any': 'أي شرط (OR)',
    'scheduledTasks.webhook.addCondition': 'إضافة شرط',
    'scheduledTasks.webhook.removeCondition': 'إزالة الشرط',
    'scheduledTasks.webhook.conditionPathPlaceholder':
      'مسار الحقل (مثال: pull_request.base.ref)',
    'scheduledTasks.webhook.conditionValuePlaceholder': 'القيمة المتوقعة',
    'scheduledTasks.webhook.conditionInPlaceholder':
      'قيم مفصولة بفواصل (مثال: opened, reopened)',
    'scheduledTasks.webhook.op.equals': 'يساوي',
    'scheduledTasks.webhook.op.not_equals': 'لا يساوي',
    'scheduledTasks.webhook.op.contains': 'يحتوي على',
    'scheduledTasks.webhook.op.starts_with': 'يبدأ بـ',
    'scheduledTasks.webhook.op.ends_with': 'ينتهي بـ',
    'scheduledTasks.webhook.op.exists': 'موجود',
    'scheduledTasks.webhook.op.not_exists': 'غير موجود',
    'scheduledTasks.webhook.op.in': 'ضمن القائمة',
    'scheduledTasks.webhook.remove': 'إزالة Webhook',
    'scheduledTasks.webhook.removeConfirm':
      'حذف مشغّل Webhook وسجل التسليم الخاص به؟',
    'scheduledTasks.webhook.confirmRemove': 'تأكيد الإزالة',
    'scheduledTasks.webhook.removing': 'جارٍ الإزالة…',
    'scheduledTasks.webhook.save': 'حفظ الإعدادات',
    'scheduledTasks.webhook.saving': 'جارٍ الحفظ…',
    'scheduledTasks.webhook.deliveriesRefresh': 'تحديث',
    'scheduledTasks.webhook.deliveriesLoading': 'جارٍ تحميل سجل التسليم…',
    'scheduledTasks.webhook.deliveriesEmpty': 'لا توجد عمليات تسليم مسجلة بعد.',
    'scheduledTasks.webhook.deliveriesHint':
      'يعرض حتى 50 عملية تسليم مصادق عليها مع إخفاء الترويسات والحقول الحساسة.',
    'scheduledTasks.webhook.status.triggered': 'تم التشغيل',
    'scheduledTasks.webhook.status.filtered': 'تمت التصفية',
    'scheduledTasks.webhook.status.rate_limited': 'تجاوز الحد',
    'scheduledTasks.webhook.status.concurrency_limited': 'مشغول',
    'scheduledTasks.webhook.status.disabled': 'معطّل',
    'scheduledTasks.webhook.status.failed': 'فشل',
    'scheduledTasks.webhook.eventUnspecified': 'حدث عام',
    'scheduledTasks.webhook.showPayload': 'معاينة الحمولة',
    'scheduledTasks.webhook.hidePayload': 'إخفاء المعاينة',
    'scheduledTasks.webhook.openSession': 'فتح الجلسة',
    'scheduledTasks.webhook.error.loadFailed': 'فشل تحميل إعدادات Webhook.',
    'scheduledTasks.webhook.retryLoad': 'إعادة المحاولة',
    'scheduledTasks.webhook.error.saveFailed': 'فشل حفظ إعدادات Webhook.',
    'scheduledTasks.webhook.error.rotateFailed': 'فشل تدوير مفتاح Webhook.',
    'scheduledTasks.webhook.error.deleteFailed': 'فشل إزالة إعدادات Webhook.',
    'scheduledTasks.webhook.error.deliveriesFailed': 'فشل تحميل سجل التسليم.',
    'scheduledTasks.webhook.error.emptyPath':
      'يجب إدخال مسار الحقل لكل شرط في الحمولة.',
    'scheduledTasks.gate.unsupportedShort':
      'التشغيل التلقائي للبوابة غير مدعوم بعد',
    'scheduledTasks.gate.unsupportedNotice':
      'التشغيل التلقائي للمهام ذات البوابة غير مدعوم بعد في بيئة التشغيل هذه. التشغيل المجدول متوقف مؤقتًا دون تعديل آخر وقت تشغيل؛ ما يزال بإمكانك استخدام «تشغيل الآن».',
    'scheduledTasks.delivery.unsupportedNotice':
      'التسليم عبر القنوات غير مدعوم بعد في بيئة التشغيل هذه. ستعمل المهمة وفق الجدول وتبقى النتائج في الجلسة دون إرسالها إلى القناة.',
  };
