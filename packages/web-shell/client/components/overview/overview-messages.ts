/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { arPlural, plural, ruPlural } from '../../utils/plural.js';

type MessageEntry =
  | string
  | ((vars?: Record<string, string | number>) => string);

export const OVERVIEW_MESSAGES_EN: Record<string, MessageEntry> = {
  'sessionsOverview.status.error': 'Error',
  'sessionsOverview.filter.error': 'Errors',
  'sessionsOverview.filter.background': 'Background',
  'sessionsOverview.filter.prAttention': 'PR needs action',
  'sessionsOverview.filter.prMerged': 'PR merged',
  'sessionsOverview.groupByParent': 'Group sub-sessions',
  'sessionsOverview.groupByParentHint':
    'Fold sub-sessions under their parent session within each workspace',
  'sessionsOverview.expandGroup': (v) =>
    `Expand sub-sessions for ${v?.['name'] ?? ''}`,
  'sessionsOverview.collapseGroup': (v) =>
    `Collapse sub-sessions for ${v?.['name'] ?? ''}`,
  'sessionsOverview.childCount': (v) => plural(v?.['count'], 'sub-session'),
  'sessionsOverview.childAttentionCount': (v) => `${v?.['count'] ?? 0} waiting`,
  'sessionsOverview.childErrorCount': (v) => plural(v?.['count'], 'error'),
  'sessionsOverview.childRunningCount': (v) => `${v?.['count'] ?? 0} running`,
  'sessionsOverview.childBackgroundCount': (v) =>
    `${v?.['count'] ?? 0} background`,
  'sessionsOverview.childPrAttentionCount': (v) =>
    `${v?.['count'] ?? 0} PR alert`,
  'sessionsOverview.subsessionBadge': 'Sub-session',
  'sessionsOverview.progress.queued': (v) => `+${v?.['count'] ?? 0} queued`,
  'sessionsOverview.progress.background': 'Background',
  'sessionsOverview.progress.prConflict': 'PR conflict',
  'sessionsOverview.progress.prFailingCi': (v) =>
    Number(v?.['count'] ?? 0) > 1
      ? `CI failing (${v?.['count']})`
      : 'CI failing',
  'sessionsOverview.progress.prChangesRequested': 'Changes requested',
  'sessionsOverview.progress.prUnresolvedThreads': (v) =>
    `${v?.['count'] ?? 0} unresolved`,
  'sessionsOverview.progress.prBehind': 'Branch behind',
  'sessionsOverview.progress.prBlocked': 'Merge blocked',
  'sessionsOverview.progress.prReady': 'Ready to merge',
  'sessionsOverview.progress.prPendingCi': 'CI running',
  'sessionsOverview.progress.prMerged': 'PR merged',
  'sessionsOverview.stopTurn': 'Stop turn',
  'sessionsOverview.stopTurnHint': 'Cancel the active turn for this session',
  'sessionsOverview.bulkStop': 'Stop turn',
  'sessionsOverview.bulkStopCount': (v) => `Stop (${v?.['count'] ?? 0})`,
  'sessionsOverview.bulkStopHint': (v) =>
    `Cancel active turns for ${plural(v?.['count'], 'selected session')}`,
  'sessionsOverview.confirmStopTitle': 'Stop active turn?',
  'sessionsOverview.confirmStop': (v) =>
    `Cancel the active turn in "${v?.['name'] ?? ''}"? The session and its history will be kept.`,
  'sessionsOverview.confirmStopBulkTitle': (v) =>
    `Stop ${plural(v?.['count'], 'active session')}?`,
  'sessionsOverview.confirmStopBulk': (v) =>
    `Cancel active turns in ${plural(v?.['count'], 'selected session')}? Their sessions and history will be kept.`,
  'sessionsOverview.stopFailed': 'Failed to stop turn',
  'sessionsOverview.stopPartialFailure': (v) =>
    `Stopped ${v?.['succeeded'] ?? 0} of ${v?.['total'] ?? 0} sessions; ${v?.['failed'] ?? 0} failed (${v?.['details'] ?? ''})`,
  'sessionsOverview.stopBatchFailed': (v) =>
    `Failed to stop ${plural(v?.['failed'], 'session')} (${v?.['details'] ?? ''})`,
  'sessionsOverview.releaseSession': 'Release session',
  'sessionsOverview.releaseSessionHint':
    'Unload this idle session from daemon memory and free its ACP slot (history stays on disk)',
  'sessionsOverview.bulkRelease': 'Release',
  'sessionsOverview.bulkReleaseCount': (v) => `Release (${v?.['count'] ?? 0})`,
  'sessionsOverview.bulkReleaseHint': (v) =>
    `Unload ${plural(v?.['count'], 'idle live session')} from daemon memory to free ACP slots`,
  'sessionsOverview.confirmReleaseTitle': 'Release idle session?',
  'sessionsOverview.confirmRelease': (v) =>
    `Unload "${v?.['name'] ?? ''}" from daemon memory and free its ACP slot? Persisted history stays on disk and can be reopened later.`,
  'sessionsOverview.confirmReleaseBulkTitle': (v) =>
    `Release ${plural(v?.['count'], 'idle session')}?`,
  'sessionsOverview.confirmReleaseBulk': (v) =>
    `Unload ${plural(v?.['count'], 'selected idle session')} from daemon memory and free their ACP slots? Persisted history stays on disk.`,
  'sessionsOverview.releaseFailed': 'Failed to release session',
  'sessionsOverview.releasePartialFailure': (v) =>
    `Released ${v?.['succeeded'] ?? 0} of ${v?.['total'] ?? 0} sessions; ${v?.['failed'] ?? 0} failed (${v?.['details'] ?? ''})`,
  'sessionsOverview.releaseBatchFailed': (v) =>
    `Failed to release ${plural(v?.['failed'], 'session')} (${v?.['details'] ?? ''})`,
  'sessionsOverview.ambiguousSessionUnavailable':
    'Unavailable while another workspace has a live session with the same ID.',
  'sessionsOverview.fleet.providerFilterLabel': 'Filter by session source',
  'sessionsOverview.fleet.provider.all': 'All',
  'sessionsOverview.fleet.provider.local': 'Local',
  'sessionsOverview.fleet.provider.managed': 'Managed',
  'sessionsOverview.fleet.localSectionTitle': 'Local Daemon sessions',
  'sessionsOverview.fleet.managedSectionTitle': 'Managed Agent sessions',
  'sessionsOverview.fleet.providerBadge.local': 'Local',
  'sessionsOverview.fleet.providerBadge.managed': 'Managed',
  'sessionsOverview.fleet.pendingQueueTitle': (v) =>
    `Managed approvals & questions (${v?.['count'] ?? 0})`,
  'sessionsOverview.fleet.pendingApprovalBadge': 'Approval needed',
  'sessionsOverview.fleet.pendingQuestionBadge': 'Question',
  'sessionsOverview.fleet.childSessionBadge': 'Sub-task',
  'sessionsOverview.fleet.respondAction': 'Respond',
  'sessionsOverview.fleet.openAction': 'Open',
  'sessionsOverview.fleet.noWorkspace': 'No managed workspace',
  'sessionsOverview.fleet.worktreeLabel': 'Worktree',
  'sessionsOverview.fleet.worktreeState.preparing': 'Preparing',
  'sessionsOverview.fleet.worktreeState.failed': 'Failed',
  'sessionsOverview.fleet.worktreeState.blocked': 'Blocked',
  'sessionsOverview.fleet.worktreeState.removing': 'Removing',
  'sessionsOverview.fleet.worktreeState.removed': 'Removed',
  'sessionsOverview.fleet.sharedGitBadge': 'Shared local git (read-only)',
  'sessionsOverview.fleet.sharedGitDirty': (v) =>
    `${v?.['count'] ?? 0} uncommitted`,
  'sessionsOverview.fleet.sharedGitAhead': (v) => `+${v?.['count'] ?? 0} ahead`,
  'sessionsOverview.fleet.sharedGitBehind': (v) =>
    `-${v?.['count'] ?? 0} behind`,
  'sessionsOverview.fleet.readOnlyPrHint':
    'Read-only PR matched from shared local branch',
  'sessionsOverview.fleet.tasks.childAgents': (v) =>
    plural(v?.['count'], 'sub-agent'),
  'sessionsOverview.fleet.tasks.backgroundShells': (v) =>
    plural(v?.['count'], 'shell'),
  'sessionsOverview.fleet.tasks.monitors': (v) =>
    plural(v?.['count'], 'monitor'),
  'sessionsOverview.fleet.tasks.workflows': (v) =>
    plural(v?.['count'], 'workflow'),
  'sessionsOverview.fleet.tasks.other': (v) => plural(v?.['count'], 'task'),
  'sessionsOverview.fleet.tasks.failed': (v) => `${v?.['count'] ?? 0} failed`,
  'sessionsOverview.fleet.tasks.expand': (v) =>
    `Show tasks (${v?.['count'] ?? 0})`,
  'sessionsOverview.fleet.tasks.collapse': 'Hide tasks',
  'sessionsOverview.fleet.tasks.stopRequested': 'Stopping',
  'sessionsOverview.fleet.activity.runningTool': (v) =>
    `Running: ${v?.['name'] ?? ''}`,
  'sessionsOverview.fleet.loading': 'Loading Managed sessions…',
  'sessionsOverview.fleet.empty': 'No active Managed sessions.',
  'sessionsOverview.fleet.noMatches':
    'No Managed sessions match the current filter.',
  'sessionsOverview.fleet.loadFailed': 'Failed to load Managed sessions',
  'sessionsOverview.fleet.retry': 'Retry',
  'sessionsOverview.fleet.partialWarning': (v) =>
    `Some Managed fleet signals are unavailable (${v?.['details'] ?? ''}).`,
  'sessionsOverview.fleet.truncatedNotice': (v) =>
    `Showing the first ${v?.['count'] ?? 0} active Managed sessions.`,
};

export const OVERVIEW_MESSAGES_ZH: Record<string, MessageEntry> = {
  'sessionsOverview.status.error': '报错',
  'sessionsOverview.filter.error': '报错',
  'sessionsOverview.filter.background': '后台任务',
  'sessionsOverview.filter.prAttention': 'PR 需处理',
  'sessionsOverview.filter.prMerged': 'PR 已合并待收尾',
  'sessionsOverview.groupByParent': '父子归组',
  'sessionsOverview.groupByParentHint':
    '在同一工作区内将子会话折叠归组到父会话下',
  'sessionsOverview.expandGroup': (v) => `展开「${v?.['name'] ?? ''}」的子会话`,
  'sessionsOverview.collapseGroup': (v) =>
    `折叠「${v?.['name'] ?? ''}」的子会话`,
  'sessionsOverview.childCount': (v) => `${v?.['count'] ?? 0} 个子会话`,
  'sessionsOverview.childAttentionCount': (v) => `${v?.['count'] ?? 0} 待处理`,
  'sessionsOverview.childErrorCount': (v) => `${v?.['count'] ?? 0} 报错`,
  'sessionsOverview.childRunningCount': (v) => `${v?.['count'] ?? 0} 运行中`,
  'sessionsOverview.childBackgroundCount': (v) => `${v?.['count'] ?? 0} 后台`,
  'sessionsOverview.childPrAttentionCount': (v) =>
    `${v?.['count'] ?? 0} PR 告警`,
  'sessionsOverview.subsessionBadge': '子会话',
  'sessionsOverview.progress.queued': (v) => `排队 +${v?.['count'] ?? 0}`,
  'sessionsOverview.progress.background': '后台任务',
  'sessionsOverview.progress.prConflict': 'PR 冲突',
  'sessionsOverview.progress.prFailingCi': (v) =>
    Number(v?.['count'] ?? 0) > 1 ? `CI 失败 (${v?.['count']})` : 'CI 失败',
  'sessionsOverview.progress.prChangesRequested': '需修改',
  'sessionsOverview.progress.prUnresolvedThreads': (v) =>
    `${v?.['count'] ?? 0} 条未解评论`,
  'sessionsOverview.progress.prBehind': '分支落后',
  'sessionsOverview.progress.prBlocked': '合并受阻',
  'sessionsOverview.progress.prReady': '可合并',
  'sessionsOverview.progress.prPendingCi': 'CI 运行中',
  'sessionsOverview.progress.prMerged': 'PR 已合并',
  'sessionsOverview.stopTurn': '停止回合',
  'sessionsOverview.stopTurnHint': '取消该会话当前正在执行的回合',
  'sessionsOverview.bulkStop': '停止回合',
  'sessionsOverview.bulkStopCount': (v) => `停止 (${v?.['count'] ?? 0})`,
  'sessionsOverview.bulkStopHint': (v) =>
    `取消已选中 ${v?.['count'] ?? 0} 个活跃会话的当前回合`,
  'sessionsOverview.confirmStopTitle': '停止当前回合？',
  'sessionsOverview.confirmStop': (v) =>
    `确认取消「${v?.['name'] ?? ''}」当前正在运行的回合？会话与历史记录将保留。`,
  'sessionsOverview.confirmStopBulkTitle': (v) =>
    `停止 ${v?.['count'] ?? 0} 个活跃会话？`,
  'sessionsOverview.confirmStopBulk': (v) =>
    `确认取消已选中 ${v?.['count'] ?? 0} 个会话的当前回合？会话与历史记录均会保留。`,
  'sessionsOverview.stopFailed': '停止回合失败',
  'sessionsOverview.stopPartialFailure': (v) =>
    `已停止 ${v?.['succeeded'] ?? 0}/${v?.['total'] ?? 0} 个会话，${v?.['failed'] ?? 0} 个失败（${v?.['details'] ?? ''}）`,
  'sessionsOverview.stopBatchFailed': (v) =>
    `停止 ${v?.['failed'] ?? 0} 个会话失败（${v?.['details'] ?? ''}）`,
  'sessionsOverview.releaseSession': '释放空闲会话',
  'sessionsOverview.releaseSessionHint':
    '从 Daemon 内存中卸载此空闲会话并释放 ACP 槽位（历史仍保留在磁盘）',
  'sessionsOverview.bulkRelease': '释放空闲会话',
  'sessionsOverview.bulkReleaseCount': (v) => `释放 (${v?.['count'] ?? 0})`,
  'sessionsOverview.bulkReleaseHint': (v) =>
    `从 Daemon 内存中释放已选中 ${v?.['count'] ?? 0} 个空闲常驻会话并回收 ACP 槽位`,
  'sessionsOverview.confirmReleaseTitle': '释放空闲会话？',
  'sessionsOverview.confirmRelease': (v) =>
    `确认从 Daemon 内存中卸载「${v?.['name'] ?? ''}」以释放内存与 ACP 槽位？持久化历史将保留在磁盘上，后续可重新打开。`,
  'sessionsOverview.confirmReleaseBulkTitle': (v) =>
    `释放 ${v?.['count'] ?? 0} 个空闲会话？`,
  'sessionsOverview.confirmReleaseBulk': (v) =>
    `确认从 Daemon 内存中卸载已选中 ${v?.['count'] ?? 0} 个空闲会话并回收 ACP 槽位？持久化历史将保留在磁盘上。`,
  'sessionsOverview.releaseFailed': '释放会话失败',
  'sessionsOverview.releasePartialFailure': (v) =>
    `已释放 ${v?.['succeeded'] ?? 0}/${v?.['total'] ?? 0} 个会话，${v?.['failed'] ?? 0} 个失败（${v?.['details'] ?? ''}）`,
  'sessionsOverview.releaseBatchFailed': (v) =>
    `释放 ${v?.['failed'] ?? 0} 个会话失败（${v?.['details'] ?? ''}）`,
  'sessionsOverview.ambiguousSessionUnavailable':
    '其他工作区存在同 ID 的活跃会话，无法在总览中直接操作。',
  'sessionsOverview.fleet.providerFilterLabel': '按会话来源筛选',
  'sessionsOverview.fleet.provider.all': '全部',
  'sessionsOverview.fleet.provider.local': '本地',
  'sessionsOverview.fleet.provider.managed': '托管',
  'sessionsOverview.fleet.localSectionTitle': '本地 Daemon 会话',
  'sessionsOverview.fleet.managedSectionTitle': '托管 Agent 会话',
  'sessionsOverview.fleet.providerBadge.local': '本地',
  'sessionsOverview.fleet.providerBadge.managed': '托管',
  'sessionsOverview.fleet.pendingQueueTitle': (v) =>
    `托管待审批与提问（${v?.['count'] ?? 0}）`,
  'sessionsOverview.fleet.pendingApprovalBadge': '需审批',
  'sessionsOverview.fleet.pendingQuestionBadge': '需回答',
  'sessionsOverview.fleet.childSessionBadge': '子任务',
  'sessionsOverview.fleet.respondAction': '前往处理',
  'sessionsOverview.fleet.openAction': '打开',
  'sessionsOverview.fleet.noWorkspace': '未绑定托管工作区',
  'sessionsOverview.fleet.worktreeLabel': '工作树',
  'sessionsOverview.fleet.worktreeState.preparing': '准备中',
  'sessionsOverview.fleet.worktreeState.failed': '失败',
  'sessionsOverview.fleet.worktreeState.blocked': '受阻',
  'sessionsOverview.fleet.worktreeState.removing': '清理中',
  'sessionsOverview.fleet.worktreeState.removed': '已移除',
  'sessionsOverview.fleet.sharedGitBadge': '共享本地 Git（只读）',
  'sessionsOverview.fleet.sharedGitDirty': (v) =>
    `${v?.['count'] ?? 0} 处未提交`,
  'sessionsOverview.fleet.sharedGitAhead': (v) => `领先 ${v?.['count'] ?? 0}`,
  'sessionsOverview.fleet.sharedGitBehind': (v) => `落后 ${v?.['count'] ?? 0}`,
  'sessionsOverview.fleet.readOnlyPrHint': '复用共享本地分支的只读 PR 状态',
  'sessionsOverview.fleet.tasks.childAgents': (v) =>
    `${v?.['count'] ?? 0} 个子代理`,
  'sessionsOverview.fleet.tasks.backgroundShells': (v) =>
    `${v?.['count'] ?? 0} 个后台命令`,
  'sessionsOverview.fleet.tasks.monitors': (v) => `${v?.['count'] ?? 0} 个监控`,
  'sessionsOverview.fleet.tasks.workflows': (v) =>
    `${v?.['count'] ?? 0} 个工作流`,
  'sessionsOverview.fleet.tasks.other': (v) => `${v?.['count'] ?? 0} 个任务`,
  'sessionsOverview.fleet.tasks.failed': (v) => `${v?.['count'] ?? 0} 个失败`,
  'sessionsOverview.fleet.tasks.expand': (v) =>
    `展开任务（${v?.['count'] ?? 0}）`,
  'sessionsOverview.fleet.tasks.collapse': '收起任务',
  'sessionsOverview.fleet.tasks.stopRequested': '停止中',
  'sessionsOverview.fleet.activity.runningTool': (v) =>
    `运行工具：${v?.['name'] ?? ''}`,
  'sessionsOverview.fleet.loading': '正在加载托管会话…',
  'sessionsOverview.fleet.empty': '暂无活跃的托管会话。',
  'sessionsOverview.fleet.noMatches': '没有符合当前筛选条件的托管会话。',
  'sessionsOverview.fleet.loadFailed': '加载托管会话失败',
  'sessionsOverview.fleet.retry': '重试',
  'sessionsOverview.fleet.partialWarning': (v) =>
    `部分托管机群信号暂不可用（${v?.['details'] ?? ''}）。`,
  'sessionsOverview.fleet.truncatedNotice': (v) =>
    `仅展示前 ${v?.['count'] ?? 0} 个活跃托管会话（服务端仍有更多）。`,
};

export const OVERVIEW_MESSAGES_ZH_TW: Record<string, MessageEntry> = {
  'sessionsOverview.status.error': '錯誤',
  'sessionsOverview.filter.error': '錯誤',
  'sessionsOverview.filter.background': '背景工作',
  'sessionsOverview.filter.prAttention': 'PR 待處理',
  'sessionsOverview.filter.prMerged': 'PR 已合併待收尾',
  'sessionsOverview.groupByParent': '父子分組',
  'sessionsOverview.groupByParentHint':
    '在同一工作區內將子工作階段摺疊分組到父工作階段下',
  'sessionsOverview.expandGroup': (v) =>
    `展開「${v?.['name'] ?? ''}」的子工作階段`,
  'sessionsOverview.collapseGroup': (v) =>
    `摺疊「${v?.['name'] ?? ''}」的子工作階段`,
  'sessionsOverview.childCount': (v) => `${v?.['count'] ?? 0} 個子工作階段`,
  'sessionsOverview.childAttentionCount': (v) => `${v?.['count'] ?? 0} 待處理`,
  'sessionsOverview.childErrorCount': (v) => `${v?.['count'] ?? 0} 錯誤`,
  'sessionsOverview.childRunningCount': (v) => `${v?.['count'] ?? 0} 執行中`,
  'sessionsOverview.childBackgroundCount': (v) => `${v?.['count'] ?? 0} 背景`,
  'sessionsOverview.childPrAttentionCount': (v) =>
    `${v?.['count'] ?? 0} PR 警示`,
  'sessionsOverview.subsessionBadge': '子工作階段',
  'sessionsOverview.progress.queued': (v) => `佇列 +${v?.['count'] ?? 0}`,
  'sessionsOverview.progress.background': '背景工作',
  'sessionsOverview.progress.prConflict': 'PR 衝突',
  'sessionsOverview.progress.prFailingCi': (v) =>
    Number(v?.['count'] ?? 0) > 1 ? `CI 失敗 (${v?.['count']})` : 'CI 失敗',
  'sessionsOverview.progress.prChangesRequested': '需修改',
  'sessionsOverview.progress.prUnresolvedThreads': (v) =>
    `${v?.['count'] ?? 0} 則未解決討論`,
  'sessionsOverview.progress.prBehind': '分支落後',
  'sessionsOverview.progress.prBlocked': '合併受阻',
  'sessionsOverview.progress.prReady': '可合併',
  'sessionsOverview.progress.prPendingCi': 'CI 執行中',
  'sessionsOverview.progress.prMerged': 'PR 已合併',
  'sessionsOverview.stopTurn': '停止回合',
  'sessionsOverview.stopTurnHint': '取消此工作階段目前執行中的回合',
  'sessionsOverview.bulkStop': '停止回合',
  'sessionsOverview.bulkStopCount': (v) => `停止 (${v?.['count'] ?? 0})`,
  'sessionsOverview.bulkStopHint': (v) =>
    `取消已選取 ${v?.['count'] ?? 0} 個作用中工作階段的目前回合`,
  'sessionsOverview.confirmStopTitle': '停止目前回合？',
  'sessionsOverview.confirmStop': (v) =>
    `確定要取消「${v?.['name'] ?? ''}」目前執行中的回合？工作階段與歷史紀錄將會保留。`,
  'sessionsOverview.confirmStopBulkTitle': (v) =>
    `停止 ${v?.['count'] ?? 0} 個作用中工作階段？`,
  'sessionsOverview.confirmStopBulk': (v) =>
    `確定要取消已選取 ${v?.['count'] ?? 0} 個工作階段的目前回合？工作階段與歷史紀錄皆會保留。`,
  'sessionsOverview.stopFailed': '停止回合失敗',
  'sessionsOverview.stopPartialFailure': (v) =>
    `已停止 ${v?.['succeeded'] ?? 0}/${v?.['total'] ?? 0} 個工作階段，${v?.['failed'] ?? 0} 個失敗（${v?.['details'] ?? ''}）`,
  'sessionsOverview.stopBatchFailed': (v) =>
    `停止 ${v?.['failed'] ?? 0} 個工作階段失敗（${v?.['details'] ?? ''}）`,
  'sessionsOverview.releaseSession': '釋放閒置工作階段',
  'sessionsOverview.releaseSessionHint':
    '從 Daemon 記憶體卸載此閒置工作階段並釋放 ACP 插槽（歷史紀錄仍保留於磁碟）',
  'sessionsOverview.bulkRelease': '釋放閒置工作階段',
  'sessionsOverview.bulkReleaseCount': (v) => `釋放 (${v?.['count'] ?? 0})`,
  'sessionsOverview.bulkReleaseHint': (v) =>
    `從 Daemon 記憶體釋放已選取 ${v?.['count'] ?? 0} 個閒置常駐工作階段並回收 ACP 插槽`,
  'sessionsOverview.confirmReleaseTitle': '釋放閒置工作階段？',
  'sessionsOverview.confirmRelease': (v) =>
    `確定要從 Daemon 記憶體卸載「${v?.['name'] ?? ''}」以釋放記憶體與 ACP 插槽？持久化歷史紀錄仍保留在磁碟上，之後可重新開啟。`,
  'sessionsOverview.confirmReleaseBulkTitle': (v) =>
    `釋放 ${v?.['count'] ?? 0} 個閒置工作階段？`,
  'sessionsOverview.confirmReleaseBulk': (v) =>
    `確定要從 Daemon 記憶體卸載已選取 ${v?.['count'] ?? 0} 個閒置工作階段並回收 ACP 插槽？持久化歷史紀錄仍保留在磁碟上。`,
  'sessionsOverview.releaseFailed': '釋放工作階段失敗',
  'sessionsOverview.releasePartialFailure': (v) =>
    `已釋放 ${v?.['succeeded'] ?? 0}/${v?.['total'] ?? 0} 個工作階段，${v?.['failed'] ?? 0} 個失敗（${v?.['details'] ?? ''}）`,
  'sessionsOverview.releaseBatchFailed': (v) =>
    `釋放 ${v?.['failed'] ?? 0} 個工作階段失敗（${v?.['details'] ?? ''}）`,
  'sessionsOverview.ambiguousSessionUnavailable':
    '其他工作區存在相同 ID 的作用中工作階段，無法於總覽直接操作。',
  'sessionsOverview.fleet.providerFilterLabel': '依工作階段來源篩選',
  'sessionsOverview.fleet.provider.all': '全部',
  'sessionsOverview.fleet.provider.local': '本機',
  'sessionsOverview.fleet.provider.managed': '託管',
  'sessionsOverview.fleet.localSectionTitle': '本機 Daemon 工作階段',
  'sessionsOverview.fleet.managedSectionTitle': '託管 Agent 工作階段',
  'sessionsOverview.fleet.providerBadge.local': '本機',
  'sessionsOverview.fleet.providerBadge.managed': '託管',
  'sessionsOverview.fleet.pendingQueueTitle': (v) =>
    `託管待審批與提問（${v?.['count'] ?? 0}）`,
  'sessionsOverview.fleet.pendingApprovalBadge': '待審批',
  'sessionsOverview.fleet.pendingQuestionBadge': '待回答',
  'sessionsOverview.fleet.childSessionBadge': '子任務',
  'sessionsOverview.fleet.respondAction': '前往處理',
  'sessionsOverview.fleet.openAction': '開啟',
  'sessionsOverview.fleet.noWorkspace': '未繫結託管工作區',
  'sessionsOverview.fleet.worktreeLabel': '工作樹',
  'sessionsOverview.fleet.worktreeState.preparing': '準備中',
  'sessionsOverview.fleet.worktreeState.failed': '失敗',
  'sessionsOverview.fleet.worktreeState.blocked': '受阻',
  'sessionsOverview.fleet.worktreeState.removing': '清理中',
  'sessionsOverview.fleet.worktreeState.removed': '已移除',
  'sessionsOverview.fleet.sharedGitBadge': '共用本機 Git（唯讀）',
  'sessionsOverview.fleet.sharedGitDirty': (v) =>
    `${v?.['count'] ?? 0} 項未提交`,
  'sessionsOverview.fleet.sharedGitAhead': (v) => `領先 ${v?.['count'] ?? 0}`,
  'sessionsOverview.fleet.sharedGitBehind': (v) => `落後 ${v?.['count'] ?? 0}`,
  'sessionsOverview.fleet.readOnlyPrHint': '重用共用本機分支的唯讀 PR 狀態',
  'sessionsOverview.fleet.tasks.childAgents': (v) =>
    `${v?.['count'] ?? 0} 個子代理`,
  'sessionsOverview.fleet.tasks.backgroundShells': (v) =>
    `${v?.['count'] ?? 0} 個背景命令`,
  'sessionsOverview.fleet.tasks.monitors': (v) => `${v?.['count'] ?? 0} 個監控`,
  'sessionsOverview.fleet.tasks.workflows': (v) =>
    `${v?.['count'] ?? 0} 個工作流`,
  'sessionsOverview.fleet.tasks.other': (v) => `${v?.['count'] ?? 0} 個任務`,
  'sessionsOverview.fleet.tasks.failed': (v) => `${v?.['count'] ?? 0} 個失敗`,
  'sessionsOverview.fleet.tasks.expand': (v) =>
    `展開任務（${v?.['count'] ?? 0}）`,
  'sessionsOverview.fleet.tasks.collapse': '收合任務',
  'sessionsOverview.fleet.tasks.stopRequested': '停止中',
  'sessionsOverview.fleet.activity.runningTool': (v) =>
    `執行工具：${v?.['name'] ?? ''}`,
  'sessionsOverview.fleet.loading': '正在載入託管工作階段…',
  'sessionsOverview.fleet.empty': '目前沒有作用中的託管工作階段。',
  'sessionsOverview.fleet.noMatches': '沒有符合目前篩選條件的託管工作階段。',
  'sessionsOverview.fleet.loadFailed': '載入託管工作階段失敗',
  'sessionsOverview.fleet.retry': '重試',
  'sessionsOverview.fleet.partialWarning': (v) =>
    `部分託管機群訊號暫時無法使用（${v?.['details'] ?? ''}）。`,
  'sessionsOverview.fleet.truncatedNotice': (v) =>
    `僅顯示前 ${v?.['count'] ?? 0} 個作用中託管工作階段（伺服器仍有更多）。`,
};

export const OVERVIEW_MESSAGES_RU: Record<string, MessageEntry> = {
  'sessionsOverview.status.error': 'Ошибка',
  'sessionsOverview.filter.error': 'Ошибки',
  'sessionsOverview.filter.background': 'Фоновые',
  'sessionsOverview.filter.prAttention': 'PR требует действий',
  'sessionsOverview.filter.prMerged': 'PR влиты',
  'sessionsOverview.groupByParent': 'Группировать подсессии',
  'sessionsOverview.groupByParentHint':
    'Сворачивать дочерние сессии под родительской в пределах рабочей области',
  'sessionsOverview.expandGroup': (v) =>
    `Развернуть подсессии для ${v?.['name'] ?? ''}`,
  'sessionsOverview.collapseGroup': (v) =>
    `Свернуть подсессии для ${v?.['name'] ?? ''}`,
  'sessionsOverview.childCount': (v) =>
    `${v?.['count'] ?? 0} ${ruPlural(v?.['count'], 'подсессия', 'подсессии', 'подсессий')}`,
  'sessionsOverview.childAttentionCount': (v) => `${v?.['count'] ?? 0} ожидают`,
  'sessionsOverview.childErrorCount': (v) =>
    `${v?.['count'] ?? 0} ${ruPlural(v?.['count'], 'ошибка', 'ошибки', 'ошибок')}`,
  'sessionsOverview.childRunningCount': (v) => `${v?.['count'] ?? 0} в работе`,
  'sessionsOverview.childBackgroundCount': (v) => `${v?.['count'] ?? 0} в фоне`,
  'sessionsOverview.childPrAttentionCount': (v) => `${v?.['count'] ?? 0} PR`,
  'sessionsOverview.subsessionBadge': 'Подсессия',
  'sessionsOverview.progress.queued': (v) => `+${v?.['count'] ?? 0} в очереди`,
  'sessionsOverview.progress.background': 'Фон',
  'sessionsOverview.progress.prConflict': 'Конфликт PR',
  'sessionsOverview.progress.prFailingCi': (v) =>
    Number(v?.['count'] ?? 0) > 1 ? `Сбой CI (${v?.['count']})` : 'Сбой CI',
  'sessionsOverview.progress.prChangesRequested': 'Нужны правки',
  'sessionsOverview.progress.prUnresolvedThreads': (v) =>
    `${v?.['count'] ?? 0} нереш.`,
  'sessionsOverview.progress.prBehind': 'Отстаёт',
  'sessionsOverview.progress.prBlocked': 'Заблокирован',
  'sessionsOverview.progress.prReady': 'Готов к слиянию',
  'sessionsOverview.progress.prPendingCi': 'CI идёт',
  'sessionsOverview.progress.prMerged': 'PR влит',
  'sessionsOverview.stopTurn': 'Остановить ход',
  'sessionsOverview.stopTurnHint': 'Отменить активный ход в этой сессии',
  'sessionsOverview.bulkStop': 'Остановить ход',
  'sessionsOverview.bulkStopCount': (v) => `Остановить (${v?.['count'] ?? 0})`,
  'sessionsOverview.bulkStopHint': (v) =>
    `Отменить активные ходы для ${v?.['count'] ?? 0} ${ruPlural(v?.['count'], 'выбранной сессии', 'выбранных сессий', 'выбранных сессий')}`,
  'sessionsOverview.confirmStopTitle': 'Остановить активный ход?',
  'sessionsOverview.confirmStop': (v) =>
    `Отменить активный ход в «${v?.['name'] ?? ''}»? Сессия и её история сохранятся.`,
  'sessionsOverview.confirmStopBulkTitle': (v) =>
    `Остановить ${v?.['count'] ?? 0} ${ruPlural(v?.['count'], 'активную сессию', 'активные сессии', 'активных сессий')}?`,
  'sessionsOverview.confirmStopBulk': (v) =>
    `Отменить активные ходы в ${v?.['count'] ?? 0} ${ruPlural(v?.['count'], 'выбранной сессии', 'выбранных сессиях', 'выбранных сессиях')}? Сессии и история сохранятся.`,
  'sessionsOverview.stopFailed': 'Не удалось остановить ход',
  'sessionsOverview.stopPartialFailure': (v) =>
    `Остановлено ${v?.['succeeded'] ?? 0} из ${v?.['total'] ?? 0} сессий; ошибок: ${v?.['failed'] ?? 0} (${v?.['details'] ?? ''})`,
  'sessionsOverview.stopBatchFailed': (v) =>
    `Не удалось остановить ${v?.['failed'] ?? 0} ${ruPlural(v?.['failed'], 'сессию', 'сессии', 'сессий')} (${v?.['details'] ?? ''})`,
  'sessionsOverview.releaseSession': 'Освободить сессию',
  'sessionsOverview.releaseSessionHint':
    'Выгрузить простаивающую сессию из памяти демона и освободить слот ACP (история останется на диске)',
  'sessionsOverview.bulkRelease': 'Освободить',
  'sessionsOverview.bulkReleaseCount': (v) =>
    `Освободить (${v?.['count'] ?? 0})`,
  'sessionsOverview.bulkReleaseHint': (v) =>
    `Выгрузить ${v?.['count'] ?? 0} ${ruPlural(v?.['count'], 'простаивающую сессию', 'простаивающие сессии', 'простаивающих сессий')} из памяти демона`,
  'sessionsOverview.confirmReleaseTitle': 'Освободить простаивающую сессию?',
  'sessionsOverview.confirmRelease': (v) =>
    `Выгрузить «${v?.['name'] ?? ''}» из памяти демона и освободить слот ACP? История на диске сохранится.`,
  'sessionsOverview.confirmReleaseBulkTitle': (v) =>
    `Освободить ${v?.['count'] ?? 0} ${ruPlural(v?.['count'], 'простаивающую сессию', 'простаивающие сессии', 'простаивающих сессий')}?`,
  'sessionsOverview.confirmReleaseBulk': (v) =>
    `Выгрузить ${v?.['count'] ?? 0} ${ruPlural(v?.['count'], 'выбранную простаивающую сессию', 'выбранные простаивающие сессии', 'выбранных простаивающих сессий')} из памяти демона и освободить слоты ACP? История на диске сохранится.`,
  'sessionsOverview.releaseFailed': 'Не удалось освободить сессию',
  'sessionsOverview.releasePartialFailure': (v) =>
    `Освобождено ${v?.['succeeded'] ?? 0} из ${v?.['total'] ?? 0} сессий; ошибок: ${v?.['failed'] ?? 0} (${v?.['details'] ?? ''})`,
  'sessionsOverview.releaseBatchFailed': (v) =>
    `Не удалось освободить ${v?.['failed'] ?? 0} ${ruPlural(v?.['failed'], 'сессию', 'сессии', 'сессий')} (${v?.['details'] ?? ''})`,
  'sessionsOverview.ambiguousSessionUnavailable':
    'Недоступно, пока в другой рабочей области есть активная сессия с тем же ID.',
  'sessionsOverview.fleet.providerFilterLabel': 'Фильтр по источнику сессий',
  'sessionsOverview.fleet.provider.all': 'Все',
  'sessionsOverview.fleet.provider.local': 'Локальные',
  'sessionsOverview.fleet.provider.managed': 'Управляемые',
  'sessionsOverview.fleet.localSectionTitle': 'Сессии локального демона',
  'sessionsOverview.fleet.managedSectionTitle': 'Управляемые сессии агента',
  'sessionsOverview.fleet.providerBadge.local': 'Локально',
  'sessionsOverview.fleet.providerBadge.managed': 'Управляемо',
  'sessionsOverview.fleet.pendingQueueTitle': (v) =>
    `Управляемые запросы и одобрения (${v?.['count'] ?? 0})`,
  'sessionsOverview.fleet.pendingApprovalBadge': 'Нужно одобрение',
  'sessionsOverview.fleet.pendingQuestionBadge': 'Вопрос',
  'sessionsOverview.fleet.childSessionBadge': 'Подзадача',
  'sessionsOverview.fleet.respondAction': 'Ответить',
  'sessionsOverview.fleet.openAction': 'Открыть',
  'sessionsOverview.fleet.noWorkspace': 'Без управляемой области',
  'sessionsOverview.fleet.worktreeLabel': 'Рабочее дерево',
  'sessionsOverview.fleet.worktreeState.preparing': 'Подготовка',
  'sessionsOverview.fleet.worktreeState.failed': 'Сбой',
  'sessionsOverview.fleet.worktreeState.blocked': 'Заблокировано',
  'sessionsOverview.fleet.worktreeState.removing': 'Удаление',
  'sessionsOverview.fleet.worktreeState.removed': 'Удалено',
  'sessionsOverview.fleet.sharedGitBadge':
    'Общий локальный Git (только чтение)',
  'sessionsOverview.fleet.sharedGitDirty': (v) =>
    `незафиксир.: ${v?.['count'] ?? 0}`,
  'sessionsOverview.fleet.sharedGitAhead': (v) =>
    `впереди на ${v?.['count'] ?? 0}`,
  'sessionsOverview.fleet.sharedGitBehind': (v) =>
    `позади на ${v?.['count'] ?? 0}`,
  'sessionsOverview.fleet.readOnlyPrHint':
    'PR только для чтения по совпадению общей локальной ветки',
  'sessionsOverview.fleet.tasks.childAgents': (v) =>
    `${v?.['count'] ?? 0} ${ruPlural(v?.['count'], 'подагент', 'подагента', 'подагентов')}`,
  'sessionsOverview.fleet.tasks.backgroundShells': (v) =>
    `${v?.['count'] ?? 0} ${ruPlural(v?.['count'], 'фоновая команда', 'фоновые команды', 'фоновых команд')}`,
  'sessionsOverview.fleet.tasks.monitors': (v) =>
    `${v?.['count'] ?? 0} ${ruPlural(v?.['count'], 'монитор', 'монитора', 'мониторов')}`,
  'sessionsOverview.fleet.tasks.workflows': (v) =>
    `${v?.['count'] ?? 0} ${ruPlural(v?.['count'], 'процесс', 'процесса', 'процессов')}`,
  'sessionsOverview.fleet.tasks.other': (v) =>
    `${v?.['count'] ?? 0} ${ruPlural(v?.['count'], 'задача', 'задачи', 'задач')}`,
  'sessionsOverview.fleet.tasks.failed': (v) => `ошибок: ${v?.['count'] ?? 0}`,
  'sessionsOverview.fleet.tasks.expand': (v) =>
    `Показать задачи (${v?.['count'] ?? 0})`,
  'sessionsOverview.fleet.tasks.collapse': 'Скрыть задачи',
  'sessionsOverview.fleet.tasks.stopRequested': 'Остановка',
  'sessionsOverview.fleet.activity.runningTool': (v) =>
    `Инструмент: ${v?.['name'] ?? ''}`,
  'sessionsOverview.fleet.loading': 'Загрузка управляемых сессий…',
  'sessionsOverview.fleet.empty': 'Нет активных управляемых сессий.',
  'sessionsOverview.fleet.noMatches':
    'Нет управляемых сессий, подходящих под фильтр.',
  'sessionsOverview.fleet.loadFailed':
    'Не удалось загрузить управляемые сессии',
  'sessionsOverview.fleet.retry': 'Повторить',
  'sessionsOverview.fleet.partialWarning': (v) =>
    `Часть сигналов управляемого парка недоступна (${v?.['details'] ?? ''}).`,
  'sessionsOverview.fleet.truncatedNotice': (v) =>
    `Показаны первые ${v?.['count'] ?? 0} активных управляемых сессий.`,
};

export const OVERVIEW_MESSAGES_AR: Record<string, MessageEntry> = {
  'sessionsOverview.status.error': 'خطأ',
  'sessionsOverview.filter.error': 'الأخطاء',
  'sessionsOverview.filter.background': 'في الخلفية',
  'sessionsOverview.filter.prAttention': 'طلبات سحب تحتاج إجراء',
  'sessionsOverview.filter.prMerged': 'طلبات سحب مدمجة',
  'sessionsOverview.groupByParent': 'تجميع الجلسات الفرعية',
  'sessionsOverview.groupByParentHint':
    'طيّ الجلسات الفرعية تحت الجلسة الأصلية داخل كل مساحة عمل',
  'sessionsOverview.expandGroup': (v) =>
    `توسيع الجلسات الفرعية لـ ${v?.['name'] ?? ''}`,
  'sessionsOverview.collapseGroup': (v) =>
    `طيّ الجلسات الفرعية لـ ${v?.['name'] ?? ''}`,
  'sessionsOverview.childCount': (v) =>
    arPlural(
      v?.['count'],
      '0 جلسات فرعية',
      'جلسة فرعية واحدة',
      'جلستان فرعيتان',
      `${v?.['count'] ?? 0} جلسات فرعية`,
      `${v?.['count'] ?? 0} جلسة فرعية`,
      `${v?.['count'] ?? 0} جلسة فرعية`,
    ),
  'sessionsOverview.childAttentionCount': (v) =>
    `${v?.['count'] ?? 0} بانتظار إجراء`,
  'sessionsOverview.childErrorCount': (v) =>
    arPlural(
      v?.['count'],
      '0 أخطاء',
      'خطأ واحد',
      'خطآن',
      `${v?.['count'] ?? 0} أخطاء`,
      `${v?.['count'] ?? 0} خطأ`,
      `${v?.['count'] ?? 0} خطأ`,
    ),
  'sessionsOverview.childRunningCount': (v) =>
    `${v?.['count'] ?? 0} قيد التشغيل`,
  'sessionsOverview.childBackgroundCount': (v) =>
    `${v?.['count'] ?? 0} في الخلفية`,
  'sessionsOverview.childPrAttentionCount': (v) =>
    `${v?.['count'] ?? 0} تنبيه PR`,
  'sessionsOverview.subsessionBadge': 'جلسة فرعية',
  'sessionsOverview.progress.queued': (v) =>
    `+${v?.['count'] ?? 0} في الانتظار`,
  'sessionsOverview.progress.background': 'خلفية',
  'sessionsOverview.progress.prConflict': 'تعارض PR',
  'sessionsOverview.progress.prFailingCi': (v) =>
    Number(v?.['count'] ?? 0) > 1 ? `فشل CI (${v?.['count']})` : 'فشل CI',
  'sessionsOverview.progress.prChangesRequested': 'تعديلات مطلوبة',
  'sessionsOverview.progress.prUnresolvedThreads': (v) =>
    `${v?.['count'] ?? 0} غير محلولة`,
  'sessionsOverview.progress.prBehind': 'الفرع متأخر',
  'sessionsOverview.progress.prBlocked': 'الدمج محظور',
  'sessionsOverview.progress.prReady': 'جاهز للدمج',
  'sessionsOverview.progress.prPendingCi': 'CI قيد التشغيل',
  'sessionsOverview.progress.prMerged': 'PR مدمج',
  'sessionsOverview.stopTurn': 'إيقاف الجولة',
  'sessionsOverview.stopTurnHint': 'إلغاء الجولة النشطة لهذه الجلسة',
  'sessionsOverview.bulkStop': 'إيقاف الجولة',
  'sessionsOverview.bulkStopCount': (v) => `إيقاف (${v?.['count'] ?? 0})`,
  'sessionsOverview.bulkStopHint': (v) =>
    `إلغاء الجولات النشطة لعدد ${v?.['count'] ?? 0} من الجلسات المحددة`,
  'sessionsOverview.confirmStopTitle': 'إيقاف الجولة النشطة؟',
  'sessionsOverview.confirmStop': (v) =>
    `هل تريد إلغاء الجولة النشطة في «${v?.['name'] ?? ''}»؟ سيتم الاحتفاظ بالجلسة وسجلها.`,
  'sessionsOverview.confirmStopBulkTitle': (v) =>
    `إيقاف ${v?.['count'] ?? 0} جلسات نشطة؟`,
  'sessionsOverview.confirmStopBulk': (v) =>
    `هل تريد إلغاء الجولات النشطة في ${v?.['count'] ?? 0} جلسات محددة؟ سيتم الاحتفاظ بالجلسات وسجلاتها.`,
  'sessionsOverview.stopFailed': 'فشل إيقاف الجولة',
  'sessionsOverview.stopPartialFailure': (v) =>
    `تم إيقاف ${v?.['succeeded'] ?? 0} من ${v?.['total'] ?? 0} جلسات؛ فشل ${v?.['failed'] ?? 0} (${v?.['details'] ?? ''})`,
  'sessionsOverview.stopBatchFailed': (v) =>
    `فشل إيقاف ${v?.['failed'] ?? 0} جلسات (${v?.['details'] ?? ''})`,
  'sessionsOverview.releaseSession': 'تحرير الجلسة',
  'sessionsOverview.releaseSessionHint':
    'تفريغ هذه الجلسة الخاملة من ذاكرة الخدمة وتحرير منفذ ACP مع بقاء السجل على القرص',
  'sessionsOverview.bulkRelease': 'تحرير',
  'sessionsOverview.bulkReleaseCount': (v) => `تحرير (${v?.['count'] ?? 0})`,
  'sessionsOverview.bulkReleaseHint': (v) =>
    `تفريغ ${v?.['count'] ?? 0} جلسات خاملة نشطة من ذاكرة الخدمة لتحرير منافذ ACP`,
  'sessionsOverview.confirmReleaseTitle': 'تحرير الجلسة الخاملة؟',
  'sessionsOverview.confirmRelease': (v) =>
    `هل تريد تفريغ «${v?.['name'] ?? ''}» من ذاكرة الخدمة وتحرير منفذ ACP؟ سيبقى السجل المحفوظ على القرص ويمكن إعادة فتحه لاحقًا.`,
  'sessionsOverview.confirmReleaseBulkTitle': (v) =>
    `تحرير ${v?.['count'] ?? 0} جلسات خاملة؟`,
  'sessionsOverview.confirmReleaseBulk': (v) =>
    `هل تريد تفريغ ${v?.['count'] ?? 0} جلسات خاملة محددة من ذاكرة الخدمة وتحرير منافذ ACP؟ سيبقى السجل المحفوظ على القرص.`,
  'sessionsOverview.releaseFailed': 'فشل تحرير الجلسة',
  'sessionsOverview.releasePartialFailure': (v) =>
    `تم تحرير ${v?.['succeeded'] ?? 0} من ${v?.['total'] ?? 0} جلسات؛ فشل ${v?.['failed'] ?? 0} (${v?.['details'] ?? ''})`,
  'sessionsOverview.releaseBatchFailed': (v) =>
    `فشل تحرير ${v?.['failed'] ?? 0} جلسات (${v?.['details'] ?? ''})`,
  'sessionsOverview.ambiguousSessionUnavailable':
    'غير متاح طالما توجد جلسة نشطة بالمعرّف نفسه في مساحة عمل أخرى.',
  'sessionsOverview.fleet.providerFilterLabel': 'تصفية حسب مصدر الجلسة',
  'sessionsOverview.fleet.provider.all': 'الكل',
  'sessionsOverview.fleet.provider.local': 'محلي',
  'sessionsOverview.fleet.provider.managed': 'مُدار',
  'sessionsOverview.fleet.localSectionTitle': 'جلسات الخدمة المحلية',
  'sessionsOverview.fleet.managedSectionTitle': 'جلسات الوكيل المُدار',
  'sessionsOverview.fleet.providerBadge.local': 'محلي',
  'sessionsOverview.fleet.providerBadge.managed': 'مُدار',
  'sessionsOverview.fleet.pendingQueueTitle': (v) =>
    `موافقات وأسئلة الجلسات المُدارة (${v?.['count'] ?? 0})`,
  'sessionsOverview.fleet.pendingApprovalBadge': 'موافقة مطلوبة',
  'sessionsOverview.fleet.pendingQuestionBadge': 'سؤال',
  'sessionsOverview.fleet.childSessionBadge': 'مهمة فرعية',
  'sessionsOverview.fleet.respondAction': 'الرد الآن',
  'sessionsOverview.fleet.openAction': 'فتح',
  'sessionsOverview.fleet.noWorkspace': 'بدون مساحة عمل مُدارة',
  'sessionsOverview.fleet.worktreeLabel': 'شجرة العمل',
  'sessionsOverview.fleet.worktreeState.preparing': 'جارٍ التحضير',
  'sessionsOverview.fleet.worktreeState.failed': 'فشل',
  'sessionsOverview.fleet.worktreeState.blocked': 'محظور',
  'sessionsOverview.fleet.worktreeState.removing': 'جارٍ الإزالة',
  'sessionsOverview.fleet.worktreeState.removed': 'تمت الإزالة',
  'sessionsOverview.fleet.sharedGitBadge': 'Git محلي مشترك (للقراءة فقط)',
  'sessionsOverview.fleet.sharedGitDirty': (v) =>
    `${v?.['count'] ?? 0} غير مودَعة`,
  'sessionsOverview.fleet.sharedGitAhead': (v) =>
    `متقدم بـ ${v?.['count'] ?? 0}`,
  'sessionsOverview.fleet.sharedGitBehind': (v) =>
    `متأخر بـ ${v?.['count'] ?? 0}`,
  'sessionsOverview.fleet.readOnlyPrHint':
    'طلب سحب للقراءة فقط مطابق للفرع المحلي المشترك',
  'sessionsOverview.fleet.tasks.childAgents': (v) =>
    `${v?.['count'] ?? 0} وكلاء فرعيون`,
  'sessionsOverview.fleet.tasks.backgroundShells': (v) =>
    `${v?.['count'] ?? 0} أوامر خلفية`,
  'sessionsOverview.fleet.tasks.monitors': (v) =>
    `${v?.['count'] ?? 0} مراقبات`,
  'sessionsOverview.fleet.tasks.workflows': (v) =>
    `${v?.['count'] ?? 0} مسارات عمل`,
  'sessionsOverview.fleet.tasks.other': (v) => `${v?.['count'] ?? 0} مهام`,
  'sessionsOverview.fleet.tasks.failed': (v) => `${v?.['count'] ?? 0} فاشلة`,
  'sessionsOverview.fleet.tasks.expand': (v) =>
    `عرض المهام (${v?.['count'] ?? 0})`,
  'sessionsOverview.fleet.tasks.collapse': 'إخفاء المهام',
  'sessionsOverview.fleet.tasks.stopRequested': 'جارٍ الإيقاف',
  'sessionsOverview.fleet.activity.runningTool': (v) =>
    `أداة قيد التشغيل: ${v?.['name'] ?? ''}`,
  'sessionsOverview.fleet.loading': 'جارٍ تحميل الجلسات المُدارة…',
  'sessionsOverview.fleet.empty': 'لا توجد جلسات مُدارة نشطة.',
  'sessionsOverview.fleet.noMatches':
    'لا توجد جلسات مُدارة تطابق التصفية الحالية.',
  'sessionsOverview.fleet.loadFailed': 'فشل تحميل الجلسات المُدارة',
  'sessionsOverview.fleet.retry': 'إعادة المحاولة',
  'sessionsOverview.fleet.partialWarning': (v) =>
    `بعض إشارات الأسطول المُدار غير متاحة (${v?.['details'] ?? ''}).`,
  'sessionsOverview.fleet.truncatedNotice': (v) =>
    `عرض أول ${v?.['count'] ?? 0} جلسات مُدارة نشطة.`,
};
