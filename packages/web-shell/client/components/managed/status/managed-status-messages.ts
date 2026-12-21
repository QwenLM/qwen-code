/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useI18n, type WebShellLanguage } from '../../../i18n';

export interface ManagedStatusMessages {
  readonly serviceStatus: string;
  readonly dialogSubtitle: string;
  readonly allWorkspaces: string;
  readonly workspaceScopeLabel: string;
  readonly refresh: string;
  readonly refreshing: string;
  readonly retry: string;
  readonly close: string;
  readonly copy: string;
  readonly copied: string;
  readonly copySupportBundle: string;
  readonly previewSupportBundle: string;
  readonly hideSupportBundle: string;
  readonly supportBundleTitle: string;
  readonly supportBundleRedaction: string;
  readonly levelOk: string;
  readonly levelWarning: string;
  readonly levelError: string;
  readonly levelUnavailable: string;
  readonly tabOverview: string;
  readonly tabUsage: string;
  readonly tabPerformance: string;
  readonly tabDiagnostics: string;
  readonly activeTurnsCompact: string;
  readonly alertBannerRecovery: string;
  readonly alertBannerApprovals: string;
  readonly alertBannerDeliveries: string;
  readonly alertBannerQuota: string;
  readonly alertBannerSchedules: string;
  readonly alertBannerUnavailable: string;
  readonly alertBannerDegraded: string;
  readonly alertOpenAction: string;
  readonly overviewAlertsTitle: string;
  readonly overviewServiceCard: string;
  readonly overviewControlPlane: string;
  readonly overviewTenantId: string;
  readonly overviewActorId: string;
  readonly overviewServerVersion: string;
  readonly overviewContractGeneration: string;
  readonly overviewActiveStreams: string;
  readonly overviewClientFiles: string;
  readonly overviewNearestExpiry: string;
  readonly overviewQuotaCard: string;
  readonly overviewActiveTurns: string;
  readonly overviewActiveRuntimes: string;
  readonly overviewOutputCapture: string;
  readonly overviewOutputHeld: string;
  readonly overviewExtensionBytes: string;
  readonly overviewActiveWorktrees: string;
  readonly overviewRateLimit1h: string;
  readonly overviewUnlimited: string;
  readonly overviewWorkspacesCard: string;
  readonly overviewNoWorkspaces: string;
  readonly overviewRuntimeState: string;
  readonly overviewStorageState: string;
  readonly overviewIsolation: string;
  readonly overviewLogicalNode: string;
  readonly overviewActiveSessions: string;
  readonly overviewRunningTurns: string;
  readonly overviewQueuedMessages: string;
  readonly overviewLastHealth: string;
  readonly overviewRecheckRecovery: string;
  readonly overviewRechecking: string;
  readonly overviewRecheckDone: string;
  readonly overviewChannelsCard: string;
  readonly overviewNoChannels: string;
  readonly overviewPendingDeliveries: string;
  readonly overviewFailedDeliveries: string;
  readonly overviewRetryDeliveries: string;
  readonly overviewRetrying: string;
  readonly overviewRetryDone: string;
  readonly overviewSchedulesTitle: string;
  readonly overviewSchedulesEnabled: string;
  readonly overviewSchedulesBlocked: string;
  readonly overviewSchedules24h: string;
  readonly overviewGateFailures: string;
  readonly overviewPrWatchTitle: string;
  readonly overviewPrWatchActive: string;
  readonly usageDimensionLabel: string;
  readonly usageByModel: string;
  readonly usageByWorkspace: string;
  readonly usageBySource: string;
  readonly usageByModelTitle: string;
  readonly usageByWorkspaceTitle: string;
  readonly usageBySourceTitle: string;
  readonly usageSourceMain: string;
  readonly usageSourceChildAgent: string;
  readonly usageSourceScheduleChannel: string;
  readonly usageSourceSideQuery: string;
  readonly usageCacheUnavailable: string;
  readonly usageCacheUnavailableHint: string;
  readonly usageCachePartialNotice: string;
  readonly usageExportCsv: string;
  readonly usageEmptyDimension: string;
  readonly perfWindowGroup: string;
  readonly perfWindow1h: string;
  readonly perfWindow6h: string;
  readonly perfWindow24h: string;
  readonly perfQueueProvisionAvg: string;
  readonly perfTtftAvg: string;
  readonly perfEffectiveOutputSpeed: string;
  readonly perfRetryRate: string;
  readonly perfChartTitle: string;
  readonly perfChartSub: string;
  readonly perfSeriesProvision: string;
  readonly perfSeriesClaimWait: string;
  readonly perfSeriesTtft: string;
  readonly perfAttributionTitle: string;
  readonly perfAttrHealthy: string;
  readonly perfAttrProvision: string;
  readonly perfAttrClaimWait: string;
  readonly perfAttrModelTtft: string;
  readonly perfAttrModelRetries: string;
  readonly perfAttrRateLimited: string;
  readonly perfAttrInsufficient: string;
  readonly perfFailuresTitle: string;
  readonly perfFailure429: string;
  readonly perfFailure5xx: string;
  readonly perfFailureTimeout: string;
  readonly perfFailureTransport: string;
  readonly perfFailureOther: string;
  readonly perfAsyncWorkloadsTitle: string;
  readonly perfSideQueries: string;
  readonly perfWorktrees: string;
  readonly perfOutputCaptures: string;
  readonly perfNoData: string;
  readonly diagSessionsTitle: string;
  readonly diagFilterAll: string;
  readonly diagFilterApproval: string;
  readonly diagFilterRecovery: string;
  readonly diagFilterRetry: string;
  readonly diagFilterQueued: string;
  readonly diagNoSessions: string;
  readonly diagSelectSession: string;
  readonly diagBatchCancel: string;
  readonly diagConfirmBatchCancel: string;
  readonly diagCancelTurn: string;
  readonly diagConfirmCancelTurn: string;
  readonly diagConfirmYes: string;
  readonly diagConfirmNo: string;
  readonly diagPauseQueue: string;
  readonly diagResumeQueue: string;
  readonly diagOpenSession: string;
  readonly diagReadOnlyHint: string;
  readonly diagBadgeApproval: string;
  readonly diagBadgeRecovery: string;
  readonly diagBadgeRetry: string;
  readonly diagBadgeQueued: string;
  readonly diagBadgePaused: string;
  readonly diagBadgeSubSessions: string;
  readonly diagBadgeTerminal: string;
  readonly diagIncidentsTitle: string;
  readonly diagNoIncidents: string;
  readonly diagIncidentRequestId: string;
  readonly diagIncidentTrace: string;
  readonly loading: string;
  readonly failedToLoad: string;
  readonly workspaceNotFound: string;
  readonly unavailableValue: string;
  readonly lastUpdated: string;
  readonly statusConnected: string;
  readonly statusDegraded: string;
  readonly statusDisconnected: string;
  readonly roleOwner: string;
  readonly roleOperator: string;
  readonly roleReader: string;
}

export const MANAGED_STATUS_MESSAGES: Record<
  WebShellLanguage,
  ManagedStatusMessages
> = {
  en: {
    serviceStatus: 'Service Status',
    dialogSubtitle: 'Tenant-scoped service health, quotas, usage, and triage',
    allWorkspaces: 'All authorized workspaces',
    workspaceScopeLabel: 'Workspace scope',
    refresh: 'Refresh',
    refreshing: 'Refreshing…',
    retry: 'Retry',
    close: 'Close',
    copy: 'Copy',
    copied: 'Copied',
    copySupportBundle: 'Copy Support Bundle',
    previewSupportBundle: 'Support Bundle',
    hideSupportBundle: 'Hide Bundle',
    supportBundleTitle: 'Sanitized Support Bundle (JSON)',
    supportBundleRedaction:
      'Redacted: no PIDs, host paths, IPs, internal endpoints, boot/binding IDs, raw stack traces, or prompt contents.',
    levelOk: 'Healthy',
    levelWarning: 'Attention',
    levelError: 'Degraded',
    levelUnavailable: 'Unavailable',
    tabOverview: 'Overview',
    tabUsage: 'Usage',
    tabPerformance: 'Performance & Queue',
    tabDiagnostics: 'Sessions & Triage',
    activeTurnsCompact: '{count} active',
    alertBannerRecovery: '{count} workspace(s) blocked on recovery',
    alertBannerApprovals: '{count} pending approval(s)',
    alertBannerDeliveries: '{count} failed channel delivery(ies)',
    alertBannerQuota: 'Quota or rate limit under pressure',
    alertBannerSchedules: '{count} schedule gate failure(s)',
    alertBannerUnavailable: 'Control plane status unavailable',
    alertBannerDegraded: 'Service requires attention',
    alertOpenAction: 'Inspect',
    overviewAlertsTitle: 'Actionable Alerts',
    overviewServiceCard: 'Service & Connectivity',
    overviewControlPlane: 'Control plane',
    overviewTenantId: 'Tenant ID',
    overviewActorId: 'Actor',
    overviewServerVersion: 'Service version',
    overviewContractGeneration: 'Contract generation',
    overviewActiveStreams: 'Active SSE / ACP streams',
    overviewClientFiles: 'Client Files bindings',
    overviewNearestExpiry: 'Nearest expiry',
    overviewQuotaCard: 'Quotas & Capacity',
    overviewActiveTurns: 'Active turns',
    overviewActiveRuntimes: 'Active runtime slots',
    overviewOutputCapture: 'Output capture bytes',
    overviewOutputHeld: 'held',
    overviewExtensionBytes: 'Extension packages',
    overviewActiveWorktrees: 'Active worktrees',
    overviewRateLimit1h: 'Rate-limit / quota rejections (1h)',
    overviewUnlimited: 'Unlimited',
    overviewWorkspacesCard: 'Workspaces & Execution Environments',
    overviewNoWorkspaces: 'No authorized workspaces available.',
    overviewRuntimeState: 'Runtime',
    overviewStorageState: 'Storage',
    overviewIsolation: 'Isolation',
    overviewLogicalNode: 'Node',
    overviewActiveSessions: 'Sessions',
    overviewRunningTurns: 'Turns',
    overviewQueuedMessages: 'Queued',
    overviewLastHealth: 'Last health',
    overviewRecheckRecovery: 'Recheck recovery',
    overviewRechecking: 'Rechecking…',
    overviewRecheckDone: 'Recovery recheck requested',
    overviewChannelsCard: 'Channels, Schedules & PR Watch',
    overviewNoChannels: 'No channels configured.',
    overviewPendingDeliveries: 'pending',
    overviewFailedDeliveries: 'failed',
    overviewRetryDeliveries: 'Retry failed',
    overviewRetrying: 'Retrying…',
    overviewRetryDone: 'Accepted {accepted}, skipped {skipped}',
    overviewSchedulesTitle: 'Schedules',
    overviewSchedulesEnabled: 'Enabled',
    overviewSchedulesBlocked: 'Blocked',
    overviewSchedules24h: '24h outcomes (ok / fail / missed)',
    overviewGateFailures: 'Gate failures (24h)',
    overviewPrWatchTitle: 'PR Watch',
    overviewPrWatchActive: 'Active bindings',
    usageDimensionLabel: 'Usage breakdown dimension',
    usageByModel: 'By Model',
    usageByWorkspace: 'By Workspace',
    usageBySource: 'By Source',
    usageByModelTitle: 'Model Share',
    usageByWorkspaceTitle: 'Workspace Share',
    usageBySourceTitle: 'Source Share',
    usageSourceMain: 'Main turns',
    usageSourceChildAgent: 'Child agents',
    usageSourceScheduleChannel: 'Schedule / Channel',
    usageSourceSideQuery: 'Side query & compression',
    usageCacheUnavailable: 'Cache: unavailable',
    usageCacheUnavailableHint:
      'No cache telemetry reported in this window (excluded from hit rate).',
    usageCachePartialNotice:
      'Cache hit rate covers {known} of {total} requests; unreported buckets are excluded from the denominator.',
    usageExportCsv: 'Export CSV',
    usageEmptyDimension: 'No usage recorded for this breakdown.',
    perfWindowGroup: 'Performance window',
    perfWindow1h: '1H',
    perfWindow6h: '6H',
    perfWindow24h: '24H',
    perfQueueProvisionAvg: 'Queue + Provision Avg',
    perfTtftAvg: 'Model TTFT Avg',
    perfEffectiveOutputSpeed: 'Effective Output Speed',
    perfRetryRate: 'Backoff Retry Rate',
    perfChartTitle: 'Latency Decomposition',
    perfChartSub:
      'Separates runtime cold start, queue claim wait, and model TTFT.',
    perfSeriesProvision: 'Runtime provision',
    perfSeriesClaimWait: 'Claim wait',
    perfSeriesTtft: 'Model TTFT',
    perfAttributionTitle: 'Primary Attribution',
    perfAttrHealthy: 'Latency within normal range',
    perfAttrProvision: 'Dominated by runtime provisioning / cold start',
    perfAttrClaimWait: 'Dominated by turn queue claim wait',
    perfAttrModelTtft: 'Dominated by model time-to-first-token',
    perfAttrModelRetries: 'Elevated model backoff retries',
    perfAttrRateLimited: 'Dominated by upstream rate limiting (HTTP 429)',
    perfAttrInsufficient: 'Insufficient completed samples in this window',
    perfFailuresTitle: 'Failure Classification',
    perfFailure429: 'Rate limit (429)',
    perfFailure5xx: 'Upstream 5xx',
    perfFailureTimeout: 'Timeout',
    perfFailureTransport: 'Transport',
    perfFailureOther: 'Other',
    perfAsyncWorkloadsTitle: 'Background Async Workloads',
    perfSideQueries: 'Active side queries',
    perfWorktrees: 'Active worktrees',
    perfOutputCaptures: 'Active output captures',
    perfNoData: 'No performance telemetry recorded for this window.',
    diagSessionsTitle: 'Active Sessions Triage',
    diagFilterAll: 'All active',
    diagFilterApproval: 'Pending approval',
    diagFilterRecovery: 'Recovery blocked',
    diagFilterRetry: 'Retrying',
    diagFilterQueued: 'Queued input',
    diagNoSessions: 'No matching active sessions.',
    diagSelectSession: 'Select session {title}',
    diagBatchCancel: 'Cancel selected ({count})',
    diagConfirmBatchCancel: 'Confirm cancel {count} turn(s)?',
    diagCancelTurn: 'Cancel turn',
    diagConfirmCancelTurn: 'Confirm cancel?',
    diagConfirmYes: 'Confirm',
    diagConfirmNo: 'Keep running',
    diagPauseQueue: 'Pause queue',
    diagResumeQueue: 'Resume queue',
    diagOpenSession: 'Open',
    diagReadOnlyHint: 'Read-only role',
    diagBadgeApproval: '{count} approval',
    diagBadgeRecovery: 'Recovery blocked',
    diagBadgeRetry: '{count} retries',
    diagBadgeQueued: '{count} queued',
    diagBadgePaused: 'Queue paused',
    diagBadgeSubSessions: '{count} sub-sessions',
    diagBadgeTerminal: 'Terminal active',
    diagIncidentsTitle: 'Recent Incidents (24h)',
    diagNoIncidents: 'No incidents recorded in the last 24 hours.',
    diagIncidentRequestId: 'Request',
    diagIncidentTrace: 'Trace',
    loading: 'Loading service status…',
    failedToLoad: 'Failed to load status',
    workspaceNotFound:
      'The selected workspace is unavailable. Choose another workspace or retry.',
    unavailableValue: 'Unavailable',
    lastUpdated: 'Updated {time}',
    statusConnected: 'Connected',
    statusDegraded: 'Degraded',
    statusDisconnected: 'Disconnected',
    roleOwner: 'OWNER',
    roleOperator: 'OPERATOR',
    roleReader: 'READER',
  },
  'zh-CN': {
    serviceStatus: '运行状态',
    dialogSubtitle: '租户级服务健康、配额水位、用量统计与跨工作区分诊',
    allWorkspaces: '全部已授权工作区',
    workspaceScopeLabel: '工作区范围',
    refresh: '刷新',
    refreshing: '刷新中…',
    retry: '重试',
    close: '关闭',
    copy: '复制',
    copied: '已复制',
    copySupportBundle: '复制诊断包',
    previewSupportBundle: '支持诊断包',
    hideSupportBundle: '收起诊断包',
    supportBundleTitle: '脱敏支持诊断包（JSON）',
    supportBundleRedaction:
      '已脱敏：不含 PID、宿主机路径、IP、内网地址、boot/binding ID、原始异常栈或对话正文。',
    levelOk: '正常',
    levelWarning: '需关注',
    levelError: '异常',
    levelUnavailable: '不可用',
    tabOverview: '概览',
    tabUsage: '统计',
    tabPerformance: '性能与队列',
    tabDiagnostics: '活跃会话与排障',
    activeTurnsCompact: '{count} 运行中',
    alertBannerRecovery: '{count} 个工作区恢复阻塞',
    alertBannerApprovals: '{count} 项等待审批',
    alertBannerDeliveries: '{count} 条渠道投递失败',
    alertBannerQuota: '配额或限流受压',
    alertBannerSchedules: '{count} 次调度 gate 失败',
    alertBannerUnavailable: '控制面运行状态不可达',
    alertBannerDegraded: '服务存在待处理异常',
    alertOpenAction: '查看',
    overviewAlertsTitle: '可操作告警',
    overviewServiceCard: '服务与连接',
    overviewControlPlane: '控制面状态',
    overviewTenantId: '租户 ID',
    overviewActorId: '当前成员',
    overviewServerVersion: '服务版本',
    overviewContractGeneration: '契约代际',
    overviewActiveStreams: '活跃 SSE / ACP 流',
    overviewClientFiles: 'Client Files 绑定',
    overviewNearestExpiry: '最近到期',
    overviewQuotaCard: '配额与容量',
    overviewActiveTurns: '活跃 Turn',
    overviewActiveRuntimes: '活跃 Runtime 槽位',
    overviewOutputCapture: '输出捕获占用',
    overviewOutputHeld: '暂留',
    overviewExtensionBytes: '扩展包占用',
    overviewActiveWorktrees: '活跃 Worktree',
    overviewRateLimit1h: '近 1h 限流 / 配额拒收',
    overviewUnlimited: '无上限',
    overviewWorkspacesCard: '工作区与逻辑执行环境',
    overviewNoWorkspaces: '暂无已授权工作区。',
    overviewRuntimeState: '执行环境',
    overviewStorageState: '存储状态',
    overviewIsolation: '隔离级别',
    overviewLogicalNode: '逻辑节点',
    overviewActiveSessions: '活跃会话',
    overviewRunningTurns: '运行中 Turn',
    overviewQueuedMessages: '排队消息',
    overviewLastHealth: '最近健康时间',
    overviewRecheckRecovery: '恢复重检',
    overviewRechecking: '重检中…',
    overviewRecheckDone: '已发起恢复重检',
    overviewChannelsCard: '渠道、定时调度与 PR Watch',
    overviewNoChannels: '未配置渠道。',
    overviewPendingDeliveries: '待发',
    overviewFailedDeliveries: '失败',
    overviewRetryDeliveries: '重试失败投递',
    overviewRetrying: '重试中…',
    overviewRetryDone: '已受理 {accepted}，跳过 {skipped}',
    overviewSchedulesTitle: '定时调度',
    overviewSchedulesEnabled: '已启用',
    overviewSchedulesBlocked: '阻塞',
    overviewSchedules24h: '近 24h 结果（成功 / 失败 / 错过）',
    overviewGateFailures: 'Gate 失败（24h）',
    overviewPrWatchTitle: 'PR Watch',
    overviewPrWatchActive: '活跃绑定',
    usageDimensionLabel: '统计拆分维度',
    usageByModel: '按模型',
    usageByWorkspace: '按工作区',
    usageBySource: '按来源',
    usageByModelTitle: '模型占比',
    usageByWorkspaceTitle: '工作区占比',
    usageBySourceTitle: '来源占比',
    usageSourceMain: '主对话',
    usageSourceChildAgent: '子代理',
    usageSourceScheduleChannel: '调度 / 渠道',
    usageSourceSideQuery: '旁路查询与压缩',
    usageCacheUnavailable: '缓存：不可用',
    usageCacheUnavailableHint: '该窗口内无缓存上报（不计入总缓存命中率分母）。',
    usageCachePartialNotice:
      '缓存命中率仅覆盖 {known}/{total} 次已上报请求；未上报缓存的桶已排除出分母。',
    usageExportCsv: '导出 CSV',
    usageEmptyDimension: '当前维度暂无用量记录。',
    perfWindowGroup: '性能时间窗口',
    perfWindow1h: '1 小时',
    perfWindow6h: '6 小时',
    perfWindow24h: '24 小时',
    perfQueueProvisionAvg: '排队 + 冷启动均值',
    perfTtftAvg: '模型 TTFT 均值',
    perfEffectiveOutputSpeed: '有效输出速度',
    perfRetryRate: '退避重试率',
    perfChartTitle: '耗时拆解趋势',
    perfChartSub: '拆解沙箱冷启动、队列认领等待与模型首字延迟。',
    perfSeriesProvision: '环境冷启动',
    perfSeriesClaimWait: '排队等待',
    perfSeriesTtft: '模型 TTFT',
    perfAttributionTitle: '主要耗时归因',
    perfAttrHealthy: '整体延迟处于正常区间',
    perfAttrProvision: '主要由沙箱/执行环境冷启动导致',
    perfAttrClaimWait: '主要由 Turn 队列认领等待导致',
    perfAttrModelTtft: '主要由模型首字响应慢导致',
    perfAttrModelRetries: '模型退避重试率偏高',
    perfAttrRateLimited: '主要由上游限流（HTTP 429）导致',
    perfAttrInsufficient: '当前窗口内已完成样本不足',
    perfFailuresTitle: '失败分类',
    perfFailure429: '限流（429）',
    perfFailure5xx: '上游 5xx',
    perfFailureTimeout: '超时',
    perfFailureTransport: '传输中断',
    perfFailureOther: '其他',
    perfAsyncWorkloadsTitle: '后台异步负载',
    perfSideQueries: '活跃旁路查询',
    perfWorktrees: '活跃 Worktree',
    perfOutputCaptures: '活跃输出捕获',
    perfNoData: '当前窗口暂无性能遥测数据。',
    diagSessionsTitle: '跨工作区活跃会话分诊',
    diagFilterAll: '全部活跃',
    diagFilterApproval: '等待审批',
    diagFilterRecovery: '恢复阻塞',
    diagFilterRetry: '重试退避',
    diagFilterQueued: '有排队输入',
    diagNoSessions: '当前筛选下无活跃会话。',
    diagSelectSession: '选择会话 {title}',
    diagBatchCancel: '批量取消（{count}）',
    diagConfirmBatchCancel: '确认取消 {count} 个运行中 Turn？',
    diagCancelTurn: '取消 Turn',
    diagConfirmCancelTurn: '确认取消？',
    diagConfirmYes: '确认取消',
    diagConfirmNo: '继续运行',
    diagPauseQueue: '暂停队列',
    diagResumeQueue: '恢复队列',
    diagOpenSession: '跳转会话',
    diagReadOnlyHint: '只读角色不可操作他人会话',
    diagBadgeApproval: '{count} 项审批',
    diagBadgeRecovery: '恢复阻塞',
    diagBadgeRetry: '{count} 次重试',
    diagBadgeQueued: '{count} 条排队',
    diagBadgePaused: '队列已暂停',
    diagBadgeSubSessions: '{count} 个子会话',
    diagBadgeTerminal: '终端活跃',
    diagIncidentsTitle: '近 24h 受控异常事件流',
    diagNoIncidents: '近 24 小时无异常事件记录。',
    diagIncidentRequestId: '请求 ID',
    diagIncidentTrace: 'Trace',
    loading: '正在加载运行状态…',
    failedToLoad: '加载运行状态失败',
    workspaceNotFound: '所选工作区不可用，请切换工作区或重试。',
    unavailableValue: '不可用',
    lastUpdated: '更新于 {time}',
    statusConnected: '已连接',
    statusDegraded: '降级',
    statusDisconnected: '已断开',
    roleOwner: 'OWNER',
    roleOperator: 'OPERATOR',
    roleReader: 'READER',
  },
  'zh-TW': {
    serviceStatus: '運行狀態',
    dialogSubtitle: '租戶級服務健康、配額水位、用量統計與跨工作區分診',
    allWorkspaces: '全部已授權工作區',
    workspaceScopeLabel: '工作區範圍',
    refresh: '重新整理',
    refreshing: '重新整理中…',
    retry: '重試',
    close: '關閉',
    copy: '複製',
    copied: '已複製',
    copySupportBundle: '複製診斷包',
    previewSupportBundle: '支援診斷包',
    hideSupportBundle: '收起診斷包',
    supportBundleTitle: '去識別支援診斷包（JSON）',
    supportBundleRedaction:
      '已去識別：不含 PID、主機路徑、IP、內網位址、boot/binding ID、原始堆疊或對話內容。',
    levelOk: '正常',
    levelWarning: '需關注',
    levelError: '異常',
    levelUnavailable: '不可用',
    tabOverview: '概覽',
    tabUsage: '統計',
    tabPerformance: '效能與佇列',
    tabDiagnostics: '活躍會話與排障',
    activeTurnsCompact: '{count} 執行中',
    alertBannerRecovery: '{count} 個工作區恢復阻塞',
    alertBannerApprovals: '{count} 項等待審批',
    alertBannerDeliveries: '{count} 筆渠道投遞失敗',
    alertBannerQuota: '配額或限流受壓',
    alertBannerSchedules: '{count} 次排程 gate 失敗',
    alertBannerUnavailable: '控制面運行狀態無法連線',
    alertBannerDegraded: '服務存在待處理異常',
    alertOpenAction: '查看',
    overviewAlertsTitle: '可操作告警',
    overviewServiceCard: '服務與連線',
    overviewControlPlane: '控制面狀態',
    overviewTenantId: '租戶 ID',
    overviewActorId: '目前成員',
    overviewServerVersion: '服務版本',
    overviewContractGeneration: '契約代際',
    overviewActiveStreams: '活躍 SSE / ACP 串流',
    overviewClientFiles: 'Client Files 綁定',
    overviewNearestExpiry: '最近到期',
    overviewQuotaCard: '配額與容量',
    overviewActiveTurns: '活躍 Turn',
    overviewActiveRuntimes: '活躍 Runtime 槽位',
    overviewOutputCapture: '輸出擷取佔用',
    overviewOutputHeld: '暫留',
    overviewExtensionBytes: '擴充套件佔用',
    overviewActiveWorktrees: '活躍 Worktree',
    overviewRateLimit1h: '近 1h 限流 / 配額拒收',
    overviewUnlimited: '無上限',
    overviewWorkspacesCard: '工作區與邏輯執行環境',
    overviewNoWorkspaces: '尚無已授權工作區。',
    overviewRuntimeState: '執行環境',
    overviewStorageState: '儲存狀態',
    overviewIsolation: '隔離等級',
    overviewLogicalNode: '邏輯節點',
    overviewActiveSessions: '活躍會話',
    overviewRunningTurns: '執行中 Turn',
    overviewQueuedMessages: '排隊訊息',
    overviewLastHealth: '最近健康時間',
    overviewRecheckRecovery: '恢復重檢',
    overviewRechecking: '重檢中…',
    overviewRecheckDone: '已發起恢復重檢',
    overviewChannelsCard: '渠道、排程與 PR Watch',
    overviewNoChannels: '未設定渠道。',
    overviewPendingDeliveries: '待發',
    overviewFailedDeliveries: '失敗',
    overviewRetryDeliveries: '重試失敗投遞',
    overviewRetrying: '重試中…',
    overviewRetryDone: '已受理 {accepted}，略過 {skipped}',
    overviewSchedulesTitle: '定時排程',
    overviewSchedulesEnabled: '已啟用',
    overviewSchedulesBlocked: '阻塞',
    overviewSchedules24h: '近 24h 結果（成功 / 失敗 / 錯過）',
    overviewGateFailures: 'Gate 失敗（24h）',
    overviewPrWatchTitle: 'PR Watch',
    overviewPrWatchActive: '活躍綁定',
    usageDimensionLabel: '統計拆分維度',
    usageByModel: '按模型',
    usageByWorkspace: '按工作區',
    usageBySource: '按來源',
    usageByModelTitle: '模型佔比',
    usageByWorkspaceTitle: '工作區佔比',
    usageBySourceTitle: '來源佔比',
    usageSourceMain: '主對話',
    usageSourceChildAgent: '子代理',
    usageSourceScheduleChannel: '排程 / 渠道',
    usageSourceSideQuery: '旁路查詢與壓縮',
    usageCacheUnavailable: '快取：不可用',
    usageCacheUnavailableHint: '該視窗內無快取上報（不計入總快取命中率分母）。',
    usageCachePartialNotice:
      '快取命中率僅涵蓋 {known}/{total} 次已上報請求；未上報快取的桶已排除出分母。',
    usageExportCsv: '匯出 CSV',
    usageEmptyDimension: '目前維度尚無用量紀錄。',
    perfWindowGroup: '效能時間視窗',
    perfWindow1h: '1 小時',
    perfWindow6h: '6 小時',
    perfWindow24h: '24 小時',
    perfQueueProvisionAvg: '排隊 + 冷啟動平均',
    perfTtftAvg: '模型 TTFT 平均',
    perfEffectiveOutputSpeed: '有效輸出速度',
    perfRetryRate: '退避重試率',
    perfChartTitle: '耗時拆解趨勢',
    perfChartSub: '拆解沙箱冷啟動、佇列認領等待與模型首字延遲。',
    perfSeriesProvision: '環境冷啟動',
    perfSeriesClaimWait: '排隊等待',
    perfSeriesTtft: '模型 TTFT',
    perfAttributionTitle: '主要耗時歸因',
    perfAttrHealthy: '整體延遲處於正常區間',
    perfAttrProvision: '主要由執行環境冷啟動導致',
    perfAttrClaimWait: '主要由 Turn 佇列認領等待導致',
    perfAttrModelTtft: '主要由模型首字回應慢導致',
    perfAttrModelRetries: '模型退避重試率偏高',
    perfAttrRateLimited: '主要由上游限流（HTTP 429）導致',
    perfAttrInsufficient: '目前視窗內已完成樣本不足',
    perfFailuresTitle: '失敗分類',
    perfFailure429: '限流（429）',
    perfFailure5xx: '上游 5xx',
    perfFailureTimeout: '逾時',
    perfFailureTransport: '傳輸中斷',
    perfFailureOther: '其他',
    perfAsyncWorkloadsTitle: '背景非同步負載',
    perfSideQueries: '活躍旁路查詢',
    perfWorktrees: '活躍 Worktree',
    perfOutputCaptures: '活躍輸出擷取',
    perfNoData: '目前視窗尚無效能遙測資料。',
    diagSessionsTitle: '跨工作區活躍會話分診',
    diagFilterAll: '全部活躍',
    diagFilterApproval: '等待審批',
    diagFilterRecovery: '恢復阻塞',
    diagFilterRetry: '重試退避',
    diagFilterQueued: '有排隊輸入',
    diagNoSessions: '目前篩選下無活躍會話。',
    diagSelectSession: '選擇會話 {title}',
    diagBatchCancel: '批次取消（{count}）',
    diagConfirmBatchCancel: '確認取消 {count} 個執行中 Turn？',
    diagCancelTurn: '取消 Turn',
    diagConfirmCancelTurn: '確認取消？',
    diagConfirmYes: '確認取消',
    diagConfirmNo: '繼續執行',
    diagPauseQueue: '暫停佇列',
    diagResumeQueue: '恢復佇列',
    diagOpenSession: '開啟會話',
    diagReadOnlyHint: '唯讀角色無法操作他人會話',
    diagBadgeApproval: '{count} 項審批',
    diagBadgeRecovery: '恢復阻塞',
    diagBadgeRetry: '{count} 次重試',
    diagBadgeQueued: '{count} 筆排隊',
    diagBadgePaused: '佇列已暫停',
    diagBadgeSubSessions: '{count} 個子會話',
    diagBadgeTerminal: '終端活躍',
    diagIncidentsTitle: '近 24h 受控異常事件流',
    diagNoIncidents: '近 24 小時無異常事件紀錄。',
    diagIncidentRequestId: '請求 ID',
    diagIncidentTrace: 'Trace',
    loading: '正在載入運行狀態…',
    failedToLoad: '載入運行狀態失敗',
    workspaceNotFound: '所選工作區不可用，請切換工作區或重試。',
    unavailableValue: '不可用',
    lastUpdated: '更新於 {time}',
    statusConnected: '已連線',
    statusDegraded: '降級',
    statusDisconnected: '已中斷',
    roleOwner: 'OWNER',
    roleOperator: 'OPERATOR',
    roleReader: 'READER',
  },
  ru: {
    serviceStatus: 'Состояние сервиса',
    dialogSubtitle:
      'Состояние арендатора, квоты, использование и разбор активных сессий',
    allWorkspaces: 'Все доступные рабочие пространства',
    workspaceScopeLabel: 'Область рабочего пространства',
    refresh: 'Обновить',
    refreshing: 'Обновление…',
    retry: 'Повторить',
    close: 'Закрыть',
    copy: 'Копировать',
    copied: 'Скопировано',
    copySupportBundle: 'Копировать пакет поддержки',
    previewSupportBundle: 'Пакет поддержки',
    hideSupportBundle: 'Скрыть пакет',
    supportBundleTitle: 'Обезличенный пакет поддержки (JSON)',
    supportBundleRedaction:
      'Обезличено: без PID, путей хоста, IP, внутренних адресов, boot/binding ID, трассировок стека и текста запросов.',
    levelOk: 'Исправно',
    levelWarning: 'Внимание',
    levelError: 'Деградация',
    levelUnavailable: 'Недоступно',
    tabOverview: 'Обзор',
    tabUsage: 'Использование',
    tabPerformance: 'Производительность',
    tabDiagnostics: 'Сессии и диагностика',
    activeTurnsCompact: '{count} активн.',
    alertBannerRecovery: '{count} раб. пространств заблокированы',
    alertBannerApprovals: '{count} ожидают подтверждения',
    alertBannerDeliveries: '{count} ошибок доставки канала',
    alertBannerQuota: 'Квоты или лимиты под нагрузкой',
    alertBannerSchedules: '{count} сбоев шлюза расписания',
    alertBannerUnavailable: 'Плоскость управления недоступна',
    alertBannerDegraded: 'Сервис требует внимания',
    alertOpenAction: 'Открыть',
    overviewAlertsTitle: 'Активные предупреждения',
    overviewServiceCard: 'Сервис и подключения',
    overviewControlPlane: 'Плоскость управления',
    overviewTenantId: 'ID арендатора',
    overviewActorId: 'Участник',
    overviewServerVersion: 'Версия сервиса',
    overviewContractGeneration: 'Поколение контракта',
    overviewActiveStreams: 'Активные потоки SSE / ACP',
    overviewClientFiles: 'Привязки Client Files',
    overviewNearestExpiry: 'Ближайшее истечение',
    overviewQuotaCard: 'Квоты и ёмкость',
    overviewActiveTurns: 'Активные ходы',
    overviewActiveRuntimes: 'Слоты среды выполнения',
    overviewOutputCapture: 'Захват вывода',
    overviewOutputHeld: 'удержано',
    overviewExtensionBytes: 'Пакеты расширений',
    overviewActiveWorktrees: 'Активные worktree',
    overviewRateLimit1h: 'Отказы по лимитам / квотам (1ч)',
    overviewUnlimited: 'Без лимита',
    overviewWorkspacesCard: 'Рабочие пространства и среды',
    overviewNoWorkspaces: 'Нет доступных рабочих пространств.',
    overviewRuntimeState: 'Среда',
    overviewStorageState: 'Хранилище',
    overviewIsolation: 'Изоляция',
    overviewLogicalNode: 'Узел',
    overviewActiveSessions: 'Сессии',
    overviewRunningTurns: 'Ходы',
    overviewQueuedMessages: 'В очереди',
    overviewLastHealth: 'Последняя проверка',
    overviewRecheckRecovery: 'Перепроверить восстановление',
    overviewRechecking: 'Проверка…',
    overviewRecheckDone: 'Повторная проверка запрошена',
    overviewChannelsCard: 'Каналы, расписания и PR Watch',
    overviewNoChannels: 'Каналы не настроены.',
    overviewPendingDeliveries: 'в очереди',
    overviewFailedDeliveries: 'ошибки',
    overviewRetryDeliveries: 'Повторить ошибки',
    overviewRetrying: 'Повтор…',
    overviewRetryDone: 'Принято {accepted}, пропущено {skipped}',
    overviewSchedulesTitle: 'Расписания',
    overviewSchedulesEnabled: 'Включено',
    overviewSchedulesBlocked: 'Заблокировано',
    overviewSchedules24h: 'Итоги 24ч (ок / ошибка / пропуск)',
    overviewGateFailures: 'Ошибки шлюза (24ч)',
    overviewPrWatchTitle: 'PR Watch',
    overviewPrWatchActive: 'Активные привязки',
    usageDimensionLabel: 'Разрез использования',
    usageByModel: 'По моделям',
    usageByWorkspace: 'По пространствам',
    usageBySource: 'По источникам',
    usageByModelTitle: 'Доля моделей',
    usageByWorkspaceTitle: 'Доля пространств',
    usageBySourceTitle: 'Доля источников',
    usageSourceMain: 'Основные ходы',
    usageSourceChildAgent: 'Дочерние агенты',
    usageSourceScheduleChannel: 'Расписание / Канал',
    usageSourceSideQuery: 'Побочные запросы и сжатие',
    usageCacheUnavailable: 'Кэш: недоступно',
    usageCacheUnavailableHint:
      'Нет телеметрии кэша в этом окне (исключено из расчёта доли кэша).',
    usageCachePartialNotice:
      'Доля кэша покрывает {known} из {total} запросов; сегменты без данных исключены.',
    usageExportCsv: 'Экспорт CSV',
    usageEmptyDimension: 'Нет данных использования для этого разреза.',
    perfWindowGroup: 'Окно производительности',
    perfWindow1h: '1Ч',
    perfWindow6h: '6Ч',
    perfWindow24h: '24Ч',
    perfQueueProvisionAvg: 'Очередь + холодный старт (сред.)',
    perfTtftAvg: 'TTFT модели (сред.)',
    perfEffectiveOutputSpeed: 'Эффективная скорость вывода',
    perfRetryRate: 'Доля повторов с бэкоффом',
    perfChartTitle: 'Разложение задержки',
    perfChartSub:
      'Разделяет старт среды, ожидание очереди и время первого токена модели.',
    perfSeriesProvision: 'Старт среды',
    perfSeriesClaimWait: 'Ожидание очереди',
    perfSeriesTtft: 'TTFT модели',
    perfAttributionTitle: 'Основная причина',
    perfAttrHealthy: 'Задержка в пределах нормы',
    perfAttrProvision: 'Преобладает холодный старт среды выполнения',
    perfAttrClaimWait: 'Преобладает ожидание в очереди ходов',
    perfAttrModelTtft: 'Преобладает время ответа модели (TTFT)',
    perfAttrModelRetries: 'Повышенная доля повторов модели',
    perfAttrRateLimited: 'Преобладает ограничение частоты запросов (HTTP 429)',
    perfAttrInsufficient: 'Недостаточно завершённых замеров в окне',
    perfFailuresTitle: 'Классификация ошибок',
    perfFailure429: 'Лимит (429)',
    perfFailure5xx: 'Ошибка 5xx',
    perfFailureTimeout: 'Таймаут',
    perfFailureTransport: 'Транспорт',
    perfFailureOther: 'Прочее',
    perfAsyncWorkloadsTitle: 'Фоновая асинхронная нагрузка',
    perfSideQueries: 'Активные побочные запросы',
    perfWorktrees: 'Активные worktree',
    perfOutputCaptures: 'Активные захваты вывода',
    perfNoData: 'Нет телеметрии производительности за это окно.',
    diagSessionsTitle: 'Разбор активных сессий',
    diagFilterAll: 'Все активные',
    diagFilterApproval: 'Ждут одобрения',
    diagFilterRecovery: 'Блок восстановления',
    diagFilterRetry: 'Повторы',
    diagFilterQueued: 'Есть очередь',
    diagNoSessions: 'Нет подходящих активных сессий.',
    diagSelectSession: 'Выбрать сессию {title}',
    diagBatchCancel: 'Отменить выбранные ({count})',
    diagConfirmBatchCancel: 'Отменить {count} активн. ход(ов)?',
    diagCancelTurn: 'Отменить ход',
    diagConfirmCancelTurn: 'Подтвердить отмену?',
    diagConfirmYes: 'Подтвердить',
    diagConfirmNo: 'Продолжить',
    diagPauseQueue: 'Пауза очереди',
    diagResumeQueue: 'Возобновить очередь',
    diagOpenSession: 'Открыть',
    diagReadOnlyHint: 'Роль только для чтения',
    diagBadgeApproval: '{count} одобр.',
    diagBadgeRecovery: 'Блок восст.',
    diagBadgeRetry: '{count} повтор.',
    diagBadgeQueued: '{count} в очереди',
    diagBadgePaused: 'Очередь на паузе',
    diagBadgeSubSessions: '{count} подсессий',
    diagBadgeTerminal: 'Активен терминал',
    diagIncidentsTitle: 'События об ошибках (24ч)',
    diagNoIncidents: 'За последние 24 часа инцидентов не зафиксировано.',
    diagIncidentRequestId: 'Запрос',
    diagIncidentTrace: 'Trace',
    loading: 'Загрузка состояния сервиса…',
    failedToLoad: 'Не удалось загрузить состояние',
    workspaceNotFound:
      'Выбранное рабочее пространство недоступно. Выберите другое или повторите попытку.',
    unavailableValue: 'Недоступно',
    lastUpdated: 'Обновлено {time}',
    statusConnected: 'Подключено',
    statusDegraded: 'Деградация',
    statusDisconnected: 'Отключено',
    roleOwner: 'OWNER',
    roleOperator: 'OPERATOR',
    roleReader: 'READER',
  },
  ar: {
    serviceStatus: 'حالة الخدمة',
    dialogSubtitle: 'صحة الخدمة على مستوى المستأجر والحصص والاستخدام والفرز',
    allWorkspaces: 'جميع مساحات العمل المصرح بها',
    workspaceScopeLabel: 'نطاق مساحة العمل',
    refresh: 'تحديث',
    refreshing: 'جارٍ التحديث…',
    retry: 'إعادة المحاولة',
    close: 'إغلاق',
    copy: 'نسخ',
    copied: 'تم النسخ',
    copySupportBundle: 'نسخ حزمة الدعم',
    previewSupportBundle: 'حزمة الدعم',
    hideSupportBundle: 'إخفاء الحزمة',
    supportBundleTitle: 'حزمة دعم منقّحة (JSON)',
    supportBundleRedaction:
      'تم التنقيح: بدون PID أو مسارات المضيف أو عناوين IP أو نقاط النهاية الداخلية أو معرفات التمهيد/الربط أو تتبع المكدس أو محتوى المحادثات.',
    levelOk: 'سليم',
    levelWarning: 'تحتاج انتباه',
    levelError: 'متدهور',
    levelUnavailable: 'غير متاح',
    tabOverview: 'نظرة عامة',
    tabUsage: 'الاستخدام',
    tabPerformance: 'الأداء والانتظار',
    tabDiagnostics: 'الجلسات والفرز',
    activeTurnsCompact: '{count} نشط',
    alertBannerRecovery: '{count} مساحة عمل متوقفة عند الاسترداد',
    alertBannerApprovals: '{count} موافقة معلّقة',
    alertBannerDeliveries: '{count} تسليم قناة فاشل',
    alertBannerQuota: 'ضغط على الحصة أو حد المعدل',
    alertBannerSchedules: '{count} إخفاق بوابة جدولة',
    alertBannerUnavailable: 'حالة لوحة التحكم غير متاحة',
    alertBannerDegraded: 'الخدمة تتطلب الانتباه',
    alertOpenAction: 'فحص',
    overviewAlertsTitle: 'تنبيهات قابلة للإجراء',
    overviewServiceCard: 'الخدمة والاتصال',
    overviewControlPlane: 'لوحة التحكم',
    overviewTenantId: 'معرف المستأجر',
    overviewActorId: 'العضو',
    overviewServerVersion: 'إصدار الخدمة',
    overviewContractGeneration: 'جيل العقد',
    overviewActiveStreams: 'تدفقات SSE / ACP النشطة',
    overviewClientFiles: 'ارتباطات ملفات العميل',
    overviewNearestExpiry: 'أقرب انتهاء',
    overviewQuotaCard: 'الحصص والسعة',
    overviewActiveTurns: 'الأدوار النشطة',
    overviewActiveRuntimes: 'فتحات التشغيل النشطة',
    overviewOutputCapture: 'التقاط المخرجات',
    overviewOutputHeld: 'محتجز',
    overviewExtensionBytes: 'حزم الامتدادات',
    overviewActiveWorktrees: 'أشجار العمل النشطة',
    overviewRateLimit1h: 'رفض حد المعدل / الحصة (ساعة)',
    overviewUnlimited: 'غير محدود',
    overviewWorkspacesCard: 'مساحات العمل وبيئات التنفيذ',
    overviewNoWorkspaces: 'لا توجد مساحات عمل مصرح بها.',
    overviewRuntimeState: 'بيئة التشغيل',
    overviewStorageState: 'التخزين',
    overviewIsolation: 'العزل',
    overviewLogicalNode: 'العقدة',
    overviewActiveSessions: 'الجلسات',
    overviewRunningTurns: 'الأدوار',
    overviewQueuedMessages: 'في الانتظار',
    overviewLastHealth: 'آخر فحص صحة',
    overviewRecheckRecovery: 'إعادة فحص الاسترداد',
    overviewRechecking: 'جارٍ الفحص…',
    overviewRecheckDone: 'تم طلب إعادة فحص الاسترداد',
    overviewChannelsCard: 'القنوات والجدولة و PR Watch',
    overviewNoChannels: 'لا توجد قنوات مهيأة.',
    overviewPendingDeliveries: 'معلّق',
    overviewFailedDeliveries: 'فاشل',
    overviewRetryDeliveries: 'إعادة محاولة الفاشل',
    overviewRetrying: 'جارٍ إعادة المحاولة…',
    overviewRetryDone: 'تم قبول {accepted} وتخطي {skipped}',
    overviewSchedulesTitle: 'الجداول الزمنية',
    overviewSchedulesEnabled: 'مفعّل',
    overviewSchedulesBlocked: 'محظور',
    overviewSchedules24h: 'نتائج 24 ساعة (نجح / فشل / فائت)',
    overviewGateFailures: 'إخفاقات البوابة (24 ساعة)',
    overviewPrWatchTitle: 'PR Watch',
    overviewPrWatchActive: 'الارتباطات النشطة',
    usageDimensionLabel: 'بُعد تفصيل الاستخدام',
    usageByModel: 'حسب النموذج',
    usageByWorkspace: 'حسب مساحة العمل',
    usageBySource: 'حسب المصدر',
    usageByModelTitle: 'حصة النماذج',
    usageByWorkspaceTitle: 'حصة مساحات العمل',
    usageBySourceTitle: 'حصة المصادر',
    usageSourceMain: 'الأدوار الرئيسية',
    usageSourceChildAgent: 'الوكلاء الفرعيون',
    usageSourceScheduleChannel: 'الجدولة / القناة',
    usageSourceSideQuery: 'الاستعلام الجانبي والضغط',
    usageCacheUnavailable: 'التخزين المؤقت: غير متاح',
    usageCacheUnavailableHint:
      'لم يتم الإبلاغ عن قياسات التخزين المؤقت في هذه النافذة (مستبعد من المقام).',
    usageCachePartialNotice:
      'تغطي نسبة التخزين المؤقت {known} من {total} طلباً؛ تم استبعاد السلال غير المبلغ عنها.',
    usageExportCsv: 'تصدير CSV',
    usageEmptyDimension: 'لا يوجد استخدام مسجّل لهذا التفصيل.',
    perfWindowGroup: 'نافذة الأداء',
    perfWindow1h: '1س',
    perfWindow6h: '6س',
    perfWindow24h: '24س',
    perfQueueProvisionAvg: 'متوسط الانتظار + التشغيل البارد',
    perfTtftAvg: 'متوسط زمن أول رمز للنموذج',
    perfEffectiveOutputSpeed: 'سرعة الإخراج الفعالة',
    perfRetryRate: 'معدل إعادة المحاولة',
    perfChartTitle: 'تفكيك زمن الاستجابة',
    perfChartSub: 'يفصل بين تهيئة البيئة وانتظار الطابور وزمن أول رمز للنموذج.',
    perfSeriesProvision: 'تهيئة البيئة',
    perfSeriesClaimWait: 'انتظار الطابور',
    perfSeriesTtft: 'TTFT للنموذج',
    perfAttributionTitle: 'السبب الأساسي',
    perfAttrHealthy: 'زمن الاستجابة ضمن النطاق الطبيعي',
    perfAttrProvision: 'يهيمن عليه التشغيل البارد لبيئة التنفيذ',
    perfAttrClaimWait: 'يهيمن عليه انتظار طابور الأدوار',
    perfAttrModelTtft: 'يهيمن عليه زمن استجابة النموذج',
    perfAttrModelRetries: 'ارتفاع معدل إعادة محاولة النموذج',
    perfAttrRateLimited: 'يهيمن عليه تحديد معدل الطلبات (HTTP 429)',
    perfAttrInsufficient: 'عينات مكتملة غير كافية في هذه النافذة',
    perfFailuresTitle: 'تصنيف الإخفاقات',
    perfFailure429: 'حد المعدل (429)',
    perfFailure5xx: 'أخطاء 5xx',
    perfFailureTimeout: 'انتهاء المهلة',
    perfFailureTransport: 'النقل',
    perfFailureOther: 'أخرى',
    perfAsyncWorkloadsTitle: 'أحمال الخلفية غير المتزامنة',
    perfSideQueries: 'استعلامات جانبية نشطة',
    perfWorktrees: 'أشجار عمل نشطة',
    perfOutputCaptures: 'التقاطات مخرجات نشطة',
    perfNoData: 'لا توجد بيانات أداء مسجّلة لهذه النافذة.',
    diagSessionsTitle: 'فرز الجلسات النشطة',
    diagFilterAll: 'الكل النشط',
    diagFilterApproval: 'بانتظار الموافقة',
    diagFilterRecovery: 'استرداد محظور',
    diagFilterRetry: 'إعادة محاولة',
    diagFilterQueued: 'مدخلات بالطابور',
    diagNoSessions: 'لا توجد جلسات نشطة مطابقة.',
    diagSelectSession: 'تحديد الجلسة {title}',
    diagBatchCancel: 'إلغاء المحدد ({count})',
    diagConfirmBatchCancel: 'تأكيد إلغاء {count} دور؟',
    diagCancelTurn: 'إلغاء الدور',
    diagConfirmCancelTurn: 'تأكيد الإلغاء؟',
    diagConfirmYes: 'تأكيد',
    diagConfirmNo: 'إبقاء قيد التشغيل',
    diagPauseQueue: 'إيقاف الطابور مؤقتاً',
    diagResumeQueue: 'استئناف الطابور',
    diagOpenSession: 'فتح',
    diagReadOnlyHint: 'دور للقراءة فقط',
    diagBadgeApproval: '{count} موافقة',
    diagBadgeRecovery: 'استرداد محظور',
    diagBadgeRetry: '{count} محاولات',
    diagBadgeQueued: '{count} بالطابور',
    diagBadgePaused: 'الطابور متوقف مؤقتاً',
    diagBadgeSubSessions: '{count} جلسات فرعية',
    diagBadgeTerminal: 'الطرفية نشطة',
    diagIncidentsTitle: 'الأحداث الشاذة الأخيرة (24 ساعة)',
    diagNoIncidents: 'لم يتم تسجيل حوادث خلال آخر 24 ساعة.',
    diagIncidentRequestId: 'الطلب',
    diagIncidentTrace: 'Trace',
    loading: 'جارٍ تحميل حالة الخدمة…',
    failedToLoad: 'فشل تحميل الحالة',
    workspaceNotFound:
      'مساحة العمل المحددة غير متاحة. اختر مساحة عمل أخرى أو أعد المحاولة.',
    unavailableValue: 'غير متاح',
    lastUpdated: 'تم التحديث {time}',
    statusConnected: 'متصل',
    statusDegraded: 'متدهور',
    statusDisconnected: 'غير متصل',
    roleOwner: 'OWNER',
    roleOperator: 'OPERATOR',
    roleReader: 'READER',
  },
};

export function interpolateStatusMessage(
  template: string,
  params?: Record<string, string | number>,
): string {
  if (!params) return template;
  return template.replace(/\{(\w+)\}/g, (_, key: string) =>
    params[key] !== undefined ? String(params[key]) : `{${key}}`,
  );
}

export function useManagedStatusMessages(): ManagedStatusMessages {
  const { language } = useI18n();
  return MANAGED_STATUS_MESSAGES[language] ?? MANAGED_STATUS_MESSAGES.en;
}
