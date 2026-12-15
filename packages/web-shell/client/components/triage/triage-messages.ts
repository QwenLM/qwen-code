/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { arPlural, plural, ruPlural } from '../../utils/plural.js';

type MessageEntry =
  | string
  | ((vars?: Record<string, string | number>) => string);

export const TRIAGE_MESSAGES_EN: Record<string, MessageEntry> = {
  'triage.nav.prTriage': 'PR Triage',
  'triage.panel.title': 'PR Delivery Triage',
  'triage.panel.subtitle': 'Actionable pull requests across workspaces',
  'triage.panel.refreshAll': 'Refresh all',
  'triage.panel.refreshingProgress': (v) =>
    `Refreshing ${v?.['done'] ?? 0}/${v?.['total'] ?? 0}…`,
  'triage.panel.allWorkspaces': 'All workspaces',
  'triage.panel.workspaceFilterLabel': 'Filter by workspace',
  'triage.panel.loading': 'Loading pull requests across workspaces…',
  'triage.panel.empty': 'No bound pull requests across workspaces yet.',
  'triage.panel.emptyFiltered': 'No pull requests match this filter.',
  'triage.panel.openSession': 'Open session',
  'triage.panel.openExternal': 'View on GitHub',
  'triage.panel.refreshPr': 'Refresh',
  'triage.panel.refreshingPr': 'Refreshing…',
  'triage.panel.refreshFailed': 'Snapshot refresh failed.',
  'triage.panel.worktreeBranch': (v) => `Worktree: ${v?.['branch'] ?? ''}`,
  'triage.panel.snapshotPending': 'Awaiting snapshot',
  'triage.panel.stateOpen': 'Open',
  'triage.panel.stateMerged': 'Merged',
  'triage.panel.stateClosed': 'Closed',
  'triage.panel.bucketFilterLabel': 'Filter pull requests by bucket',
  'triage.panel.bucket.all': 'All',
  'triage.panel.bucket.ready': 'Ready to merge',
  'triage.panel.bucket.needs_review': 'Needs review',
  'triage.panel.bucket.ci_failing': 'CI failing',
  'triage.panel.bucket.behind_or_conflict': 'Behind / conflict',
  'triage.panel.bucket.checks_pending': 'In progress',
  'triage.panel.bucket.closeout': 'Merged / closeout',
  'triage.panel.closeoutAction': 'Closeout',
  'triage.panel.batchRefreshFailed': (v) =>
    `${plural(v?.['count'], 'PR refresh')} failed.`,
  'triage.closeout.title': (v) => `Closeout PR #${v?.['number'] ?? ''}`,
  'triage.closeout.description':
    'Review the steps below before running closeout. Dirty, locked, or protected worktrees are always skipped.',
  'triage.closeout.probing': 'Checking session and worktree safety…',
  'triage.closeout.scopeBlocked':
    'This workspace is untrusted or unavailable. Closeout cannot run.',
  'triage.closeout.stepArchiveTitle': 'Archive session',
  'triage.closeout.stepArchiveReady': (v) =>
    `Archive "${v?.['session'] ?? ''}" when idle.`,
  'triage.closeout.stepArchiveAlready':
    'Session is already archived and will be skipped.',
  'triage.closeout.stepArchiveUnsupported':
    'Session archiving is unavailable for this workspace and will be skipped.',
  'triage.closeout.stepWorktreeTitle': 'Clean up linked worktree',
  'triage.closeout.stepWorktreeNone': 'No linked worktree on this session.',
  'triage.closeout.stepWorktreeAlreadyRemoved':
    'Linked worktree is already removed.',
  'triage.closeout.stepWorktreeClean': (v) =>
    `Clean worktree at ${v?.['path'] ?? ''} will be removed without --force.`,
  'triage.closeout.stepWorktreeDirty': (v) =>
    `Skipped: ${plural(v?.['count'], 'uncommitted change')} in ${v?.['path'] ?? ''}.`,
  'triage.closeout.stepWorktreeLocked': (v) =>
    `Skipped: worktree at ${v?.['path'] ?? ''} is locked.`,
  'triage.closeout.stepWorktreeProtected': (v) =>
    `Skipped: ${v?.['path'] ?? ''} is a protected checkout.`,
  'triage.closeout.stepWorktreeStatusUnknown': (v) =>
    `Skipped: could not verify cleanliness of ${v?.['path'] ?? ''}.`,
  'triage.closeout.stepWorktreeUnsupported':
    'Skipped: workspace worktree removal is unavailable.',
  'triage.closeout.runButton': 'Run closeout',
  'triage.closeout.runningButton': 'Running closeout…',
  'triage.closeout.doneButton': 'Done',
  'triage.closeout.cancelButton': 'Cancel',
  'triage.closeout.statusSucceeded': 'Done',
  'triage.closeout.statusSkipped': 'Skipped',
  'triage.closeout.statusFailed': 'Failed',
  'triage.closeout.resultArchiveSucceeded': 'Session archived.',
  'triage.closeout.resultArchiveAlready': 'Session was already archived.',
  'triage.closeout.resultArchiveFailed': (v) =>
    `Archive failed: ${v?.['reason'] ?? ''}`,
  'triage.closeout.resultWorktreeRemoved': 'Clean worktree removed.',
  'triage.closeout.resultWorktreeDirRemains':
    'Worktree unregistered; directory still remains on disk.',
  'triage.closeout.resultWorktreeRefused': (v) =>
    `Skipped safely: ${v?.['reason'] ?? ''}`,
  'triage.attention.barRegion': 'Attention queue',
  'triage.attention.totalLabel': (v) =>
    `${v?.['count'] ?? 0} needing attention`,
  'triage.attention.openQueue': 'Review queue',
  'triage.attention.openPrTriage': 'PR Triage',
  'triage.attention.kind.permission': 'Approval',
  'triage.attention.kind.question': 'Question',
  'triage.attention.kind.turn_error': 'Error',
  'triage.attention.kind.pr_decision': 'PR review',
  'triage.attention.chipCount': (v) =>
    `${v?.['label'] ?? ''} · ${v?.['count'] ?? 0}`,
  'triage.attention.drawerTitle': 'Attention Queue',
  'triage.attention.progress': (v) =>
    `${v?.['current'] ?? 0} of ${v?.['total'] ?? 0}`,
  'triage.attention.prev': 'Previous',
  'triage.attention.next': 'Next',
  'triage.attention.skip': 'Skip',
  'triage.attention.close': 'Close',
  'triage.attention.allClearTitle': 'Queue clear',
  'triage.attention.allClearBody': 'All blocking items have been handled.',
  'triage.attention.allSkippedBody': (v) =>
    `${plural(v?.['count'], 'item')} skipped for now.`,
  'triage.attention.restoreSkipped': (v) =>
    `Restore ${v?.['count'] ?? 0} skipped`,
  'triage.attention.loadingDetail': 'Loading live details…',
  'triage.attention.loadDetailFailed':
    'Could not load live details. Retry or open the session.',
  'triage.attention.retryLoad': 'Retry',
  'triage.attention.permissionFallbackTitle': 'Tool approval required',
  'triage.attention.approve': 'Approve',
  'triage.attention.deny': 'Deny',
  'triage.attention.submitting': 'Submitting…',
  'triage.attention.voteFailed':
    'Failed to submit decision. Retry or open the session.',
  'triage.attention.alreadyResolved': 'This request was already resolved.',
  'triage.attention.openSessionAction': 'Open session',
  'triage.attention.answerInSession': 'Open session to answer',
  'triage.attention.inspectErrorInSession': 'Open session to inspect',
  'triage.attention.questionFallback':
    'This session is waiting for your answer.',
  'triage.attention.errorFallback': 'The latest turn ended with an error.',
  'triage.attention.prSummary': (v) => `PR #${v?.['number'] ?? ''}`,
  'triage.attention.untitledSession': 'Untitled session',
};

export const TRIAGE_MESSAGES_ZH: Record<string, MessageEntry> = {
  'triage.nav.prTriage': 'PR 作战室',
  'triage.panel.title': 'PR 交付作战室',
  'triage.panel.subtitle': '按交付决策分桶汇总跨工作区 PR',
  'triage.panel.refreshAll': '刷新全部',
  'triage.panel.refreshingProgress': (v) =>
    `正在刷新 ${v?.['done'] ?? 0}/${v?.['total'] ?? 0}…`,
  'triage.panel.allWorkspaces': '全部工作区',
  'triage.panel.workspaceFilterLabel': '按工作区筛选',
  'triage.panel.loading': '正在加载跨工作区 PR…',
  'triage.panel.empty': '各工作区暂未关联任何 PR。',
  'triage.panel.emptyFiltered': '当前筛选条件下没有匹配的 PR。',
  'triage.panel.openSession': '打开会话',
  'triage.panel.openExternal': '在 GitHub 查看',
  'triage.panel.refreshPr': '刷新',
  'triage.panel.refreshingPr': '正在刷新…',
  'triage.panel.refreshFailed': '快照刷新失败。',
  'triage.panel.worktreeBranch': (v) => `工作树：${v?.['branch'] ?? ''}`,
  'triage.panel.snapshotPending': '等待首次同步',
  'triage.panel.stateOpen': '开放中',
  'triage.panel.stateMerged': '已合并',
  'triage.panel.stateClosed': '已关闭',
  'triage.panel.bucketFilterLabel': '按分桶筛选 PR',
  'triage.panel.bucket.all': '全部',
  'triage.panel.bucket.ready': '可直接合并',
  'triage.panel.bucket.needs_review': '需回应评审',
  'triage.panel.bucket.ci_failing': 'CI 失败待修',
  'triage.panel.bucket.behind_or_conflict': '落后或冲突',
  'triage.panel.bucket.checks_pending': '检查进行中',
  'triage.panel.bucket.closeout': '已合并待收尾',
  'triage.panel.closeoutAction': '一键收尾',
  'triage.panel.batchRefreshFailed': (v) =>
    `有 ${v?.['count'] ?? 0} 个 PR 刷新失败。`,
  'triage.closeout.title': (v) => `收尾 PR #${v?.['number'] ?? ''}`,
  'triage.closeout.description':
    '执行收尾前请确认以下步骤。包含未提交变更、已锁定或受保护的 worktree 一律默认跳过。',
  'triage.closeout.probing': '正在检查会话与 worktree 安全性…',
  'triage.closeout.scopeBlocked': '当前工作区不受信任或不可用，无法执行收尾。',
  'triage.closeout.stepArchiveTitle': '归档会话',
  'triage.closeout.stepArchiveReady': (v) =>
    `空闲时归档会话「${v?.['session'] ?? ''}」。`,
  'triage.closeout.stepArchiveAlready': '会话已归档，将跳过此步。',
  'triage.closeout.stepArchiveUnsupported':
    '该工作区暂不支持归档，将跳过此步。',
  'triage.closeout.stepWorktreeTitle': '清理关联 worktree',
  'triage.closeout.stepWorktreeNone': '此会话没有关联 worktree。',
  'triage.closeout.stepWorktreeAlreadyRemoved': '关联 worktree 已被移除。',
  'triage.closeout.stepWorktreeClean': (v) =>
    `工作树 ${v?.['path'] ?? ''} 干净，将安全移除（不使用 --force）。`,
  'triage.closeout.stepWorktreeDirty': (v) =>
    `已跳过：${v?.['path'] ?? ''} 存在 ${v?.['count'] ?? 0} 处未提交变更。`,
  'triage.closeout.stepWorktreeLocked': (v) =>
    `已跳过：${v?.['path'] ?? ''} 处于锁定状态。`,
  'triage.closeout.stepWorktreeProtected': (v) =>
    `已跳过：${v?.['path'] ?? ''} 是受保护的工作目录。`,
  'triage.closeout.stepWorktreeStatusUnknown': (v) =>
    `已跳过：无法验证 ${v?.['path'] ?? ''} 是否干净。`,
  'triage.closeout.stepWorktreeUnsupported':
    '已跳过：当前工作区不支持移除 worktree。',
  'triage.closeout.runButton': '执行收尾',
  'triage.closeout.runningButton': '正在收尾…',
  'triage.closeout.doneButton': '完成',
  'triage.closeout.cancelButton': '取消',
  'triage.closeout.statusSucceeded': '已完成',
  'triage.closeout.statusSkipped': '已跳过',
  'triage.closeout.statusFailed': '失败',
  'triage.closeout.resultArchiveSucceeded': '会话已归档。',
  'triage.closeout.resultArchiveAlready': '会话此前已归档。',
  'triage.closeout.resultArchiveFailed': (v) =>
    `归档失败：${v?.['reason'] ?? ''}`,
  'triage.closeout.resultWorktreeRemoved': '干净的 worktree 已移除。',
  'triage.closeout.resultWorktreeDirRemains':
    'Git 已注销该 worktree，但磁盘目录仍保留。',
  'triage.closeout.resultWorktreeRefused': (v) =>
    `已安全跳过：${v?.['reason'] ?? ''}`,
  'triage.attention.barRegion': '待我处理队列',
  'triage.attention.totalLabel': (v) => `待处理 ${v?.['count'] ?? 0} 项`,
  'triage.attention.openQueue': '开始处理',
  'triage.attention.openPrTriage': 'PR 作战室',
  'triage.attention.kind.permission': '待审批',
  'triage.attention.kind.question': '待回答',
  'triage.attention.kind.turn_error': '报错',
  'triage.attention.kind.pr_decision': 'PR 决策',
  'triage.attention.chipCount': (v) =>
    `${v?.['label'] ?? ''}（${v?.['count'] ?? 0}）`,
  'triage.attention.drawerTitle': '待我处理队列',
  'triage.attention.progress': (v) =>
    `第 ${v?.['current'] ?? 0} / ${v?.['total'] ?? 0} 项`,
  'triage.attention.prev': '上一条',
  'triage.attention.next': '下一条',
  'triage.attention.skip': '跳过',
  'triage.attention.close': '关闭',
  'triage.attention.allClearTitle': '队列已清空',
  'triage.attention.allClearBody': '当前所有阻塞项均已处理完毕。',
  'triage.attention.allSkippedBody': (v) =>
    `本轮已跳过 ${v?.['count'] ?? 0} 项。`,
  'triage.attention.restoreSkipped': (v) =>
    `恢复已跳过的 ${v?.['count'] ?? 0} 项`,
  'triage.attention.loadingDetail': '正在加载实时详情…',
  'triage.attention.loadDetailFailed': '实时详情加载失败，请重试或打开会话。',
  'triage.attention.retryLoad': '重试',
  'triage.attention.permissionFallbackTitle': '需要工具执行审批',
  'triage.attention.approve': '批准',
  'triage.attention.deny': '拒绝',
  'triage.attention.submitting': '提交中…',
  'triage.attention.voteFailed': '审批提交失败，请重试或打开会话。',
  'triage.attention.alreadyResolved': '该请求已在别处处理。',
  'triage.attention.openSessionAction': '打开会话',
  'triage.attention.answerInSession': '打开会话回答',
  'triage.attention.inspectErrorInSession': '打开会话处理',
  'triage.attention.questionFallback': '此会话正在等待你的回答。',
  'triage.attention.errorFallback': '最近一轮执行出现错误。',
  'triage.attention.prSummary': (v) => `PR #${v?.['number'] ?? ''} 需决策`,
  'triage.attention.untitledSession': '未命名会话',
};

export const TRIAGE_MESSAGES_ZH_TW: Record<string, MessageEntry> = {
  'triage.nav.prTriage': 'PR 作戰室',
  'triage.panel.title': 'PR 交付作戰室',
  'triage.panel.subtitle': '依交付決策分類彙整跨工作區 PR',
  'triage.panel.refreshAll': '全部重新整理',
  'triage.panel.refreshingProgress': (v) =>
    `正在重新整理 ${v?.['done'] ?? 0}/${v?.['total'] ?? 0}…`,
  'triage.panel.allWorkspaces': '所有工作區',
  'triage.panel.workspaceFilterLabel': '依工作區篩選',
  'triage.panel.loading': '正在載入跨工作區 PR…',
  'triage.panel.empty': '各工作區尚未連結任何 PR。',
  'triage.panel.emptyFiltered': '目前篩選條件下沒有符合的 PR。',
  'triage.panel.openSession': '開啟工作階段',
  'triage.panel.openExternal': '在 GitHub 檢視',
  'triage.panel.refreshPr': '重新整理',
  'triage.panel.refreshingPr': '正在重新整理…',
  'triage.panel.refreshFailed': '快照重新整理失敗。',
  'triage.panel.worktreeBranch': (v) => `工作樹：${v?.['branch'] ?? ''}`,
  'triage.panel.snapshotPending': '等待首次同步',
  'triage.panel.stateOpen': '開放中',
  'triage.panel.stateMerged': '已合併',
  'triage.panel.stateClosed': '已關閉',
  'triage.panel.bucketFilterLabel': '依分桶篩選 PR',
  'triage.panel.bucket.all': '全部',
  'triage.panel.bucket.ready': '可直接合併',
  'triage.panel.bucket.needs_review': '需回應檢閱',
  'triage.panel.bucket.ci_failing': 'CI 失敗待修',
  'triage.panel.bucket.behind_or_conflict': '落後或衝突',
  'triage.panel.bucket.checks_pending': '檢查進行中',
  'triage.panel.bucket.closeout': '已合併待收尾',
  'triage.panel.closeoutAction': '一鍵收尾',
  'triage.panel.batchRefreshFailed': (v) =>
    `有 ${v?.['count'] ?? 0} 個 PR 重新整理失敗。`,
  'triage.closeout.title': (v) => `收尾 PR #${v?.['number'] ?? ''}`,
  'triage.closeout.description':
    '執行收尾前請確認以下步驟。包含未提交變更、已鎖定或受保護的 worktree 一律預設略過。',
  'triage.closeout.probing': '正在檢查工作階段與 worktree 安全性…',
  'triage.closeout.scopeBlocked':
    '目前工作區不受信任或無法使用，無法執行收尾。',
  'triage.closeout.stepArchiveTitle': '封存工作階段',
  'triage.closeout.stepArchiveReady': (v) =>
    `閒置時封存工作階段「${v?.['session'] ?? ''}」。`,
  'triage.closeout.stepArchiveAlready': '工作階段已封存，將略過此步驟。',
  'triage.closeout.stepArchiveUnsupported':
    '此工作區尚未支援封存，將略過此步驟。',
  'triage.closeout.stepWorktreeTitle': '清理連結的 worktree',
  'triage.closeout.stepWorktreeNone': '此工作階段沒有連結的 worktree。',
  'triage.closeout.stepWorktreeAlreadyRemoved': '連結的 worktree 已移除。',
  'triage.closeout.stepWorktreeClean': (v) =>
    `乾淨的 worktree ${v?.['path'] ?? ''} 將安全移除（不使用 --force）。`,
  'triage.closeout.stepWorktreeDirty': (v) =>
    `已略過：${v?.['path'] ?? ''} 有 ${v?.['count'] ?? 0} 處未提交變更。`,
  'triage.closeout.stepWorktreeLocked': (v) =>
    `已略過：${v?.['path'] ?? ''} 處於鎖定狀態。`,
  'triage.closeout.stepWorktreeProtected': (v) =>
    `已略過：${v?.['path'] ?? ''} 為受保護的工作目錄。`,
  'triage.closeout.stepWorktreeStatusUnknown': (v) =>
    `已略過：無法確認 ${v?.['path'] ?? ''} 是否乾淨。`,
  'triage.closeout.stepWorktreeUnsupported':
    '已略過：目前工作區不支援移除 worktree。',
  'triage.closeout.runButton': '執行收尾',
  'triage.closeout.runningButton': '正在收尾…',
  'triage.closeout.doneButton': '完成',
  'triage.closeout.cancelButton': '取消',
  'triage.closeout.statusSucceeded': '已完成',
  'triage.closeout.statusSkipped': '已略過',
  'triage.closeout.statusFailed': '失敗',
  'triage.closeout.resultArchiveSucceeded': '工作階段已封存。',
  'triage.closeout.resultArchiveAlready': '工作階段先前已封存。',
  'triage.closeout.resultArchiveFailed': (v) =>
    `封存失敗：${v?.['reason'] ?? ''}`,
  'triage.closeout.resultWorktreeRemoved': '乾淨的 worktree 已移除。',
  'triage.closeout.resultWorktreeDirRemains':
    'Git 已取消登錄該 worktree，但磁碟目錄仍保留。',
  'triage.closeout.resultWorktreeRefused': (v) =>
    `已安全略過：${v?.['reason'] ?? ''}`,
  'triage.attention.barRegion': '待處理佇列',
  'triage.attention.totalLabel': (v) => `待處理 ${v?.['count'] ?? 0} 項`,
  'triage.attention.openQueue': '開始處理',
  'triage.attention.openPrTriage': 'PR 作戰室',
  'triage.attention.kind.permission': '待核准',
  'triage.attention.kind.question': '待回答',
  'triage.attention.kind.turn_error': '錯誤',
  'triage.attention.kind.pr_decision': 'PR 決策',
  'triage.attention.chipCount': (v) =>
    `${v?.['label'] ?? ''}（${v?.['count'] ?? 0}）`,
  'triage.attention.drawerTitle': '待處理佇列',
  'triage.attention.progress': (v) =>
    `第 ${v?.['current'] ?? 0} / ${v?.['total'] ?? 0} 項`,
  'triage.attention.prev': '上一項',
  'triage.attention.next': '下一項',
  'triage.attention.skip': '略過',
  'triage.attention.close': '關閉',
  'triage.attention.allClearTitle': '佇列已清空',
  'triage.attention.allClearBody': '目前所有阻塞項目皆已處理完成。',
  'triage.attention.allSkippedBody': (v) =>
    `本輪已略過 ${v?.['count'] ?? 0} 項。`,
  'triage.attention.restoreSkipped': (v) =>
    `復原已略過的 ${v?.['count'] ?? 0} 項`,
  'triage.attention.loadingDetail': '正在載入即時詳細資訊…',
  'triage.attention.loadDetailFailed':
    '無法載入即時詳細資訊，請重試或開啟工作階段。',
  'triage.attention.retryLoad': '重試',
  'triage.attention.permissionFallbackTitle': '需要工具執行核准',
  'triage.attention.approve': '核准',
  'triage.attention.deny': '拒絕',
  'triage.attention.submitting': '送出中…',
  'triage.attention.voteFailed': '核准送出失敗，請重試或開啟工作階段。',
  'triage.attention.alreadyResolved': '此請求已在別處處理。',
  'triage.attention.openSessionAction': '開啟工作階段',
  'triage.attention.answerInSession': '開啟工作階段回答',
  'triage.attention.inspectErrorInSession': '開啟工作階段處理',
  'triage.attention.questionFallback': '此工作階段正在等待您的回答。',
  'triage.attention.errorFallback': '最近一輪執行發生錯誤。',
  'triage.attention.prSummary': (v) => `PR #${v?.['number'] ?? ''} 需決策`,
  'triage.attention.untitledSession': '未命名工作階段',
};

export const TRIAGE_MESSAGES_RU: Record<string, MessageEntry> = {
  'triage.nav.prTriage': 'Разбор PR',
  'triage.panel.title': 'Центр доставки PR',
  'triage.panel.subtitle': 'Актуальные pull request по всем рабочим областям',
  'triage.panel.refreshAll': 'Обновить все',
  'triage.panel.refreshingProgress': (v) =>
    `Обновление ${v?.['done'] ?? 0}/${v?.['total'] ?? 0}…`,
  'triage.panel.allWorkspaces': 'Все рабочие области',
  'triage.panel.workspaceFilterLabel': 'Фильтр по рабочей области',
  'triage.panel.loading': 'Загрузка pull request по рабочим областям…',
  'triage.panel.empty': 'Связанных pull request пока нет.',
  'triage.panel.emptyFiltered': 'Нет pull request для выбранного фильтра.',
  'triage.panel.openSession': 'Открыть сессию',
  'triage.panel.openExternal': 'Открыть на GitHub',
  'triage.panel.refreshPr': 'Обновить',
  'triage.panel.refreshingPr': 'Обновление…',
  'triage.panel.refreshFailed': 'Не удалось обновить снимок.',
  'triage.panel.worktreeBranch': (v) =>
    `Рабочее дерево: ${v?.['branch'] ?? ''}`,
  'triage.panel.snapshotPending': 'Ожидание снимка',
  'triage.panel.stateOpen': 'Открыт',
  'triage.panel.stateMerged': 'Слит',
  'triage.panel.stateClosed': 'Закрыт',
  'triage.panel.bucketFilterLabel': 'Фильтр pull request по стадии',
  'triage.panel.bucket.all': 'Все',
  'triage.panel.bucket.ready': 'Готово к слиянию',
  'triage.panel.bucket.needs_review': 'Нужен ответ ревью',
  'triage.panel.bucket.ci_failing': 'Ошибка CI',
  'triage.panel.bucket.behind_or_conflict': 'Отстаёт / конфликт',
  'triage.panel.bucket.checks_pending': 'В процессе',
  'triage.panel.bucket.closeout': 'Слито / закрытие',
  'triage.panel.closeoutAction': 'Завершить',
  'triage.panel.batchRefreshFailed': (v) =>
    `Ошибок обновления PR: ${v?.['count'] ?? 0}.`,
  'triage.closeout.title': (v) => `Завершение PR #${v?.['number'] ?? ''}`,
  'triage.closeout.description':
    'Проверьте шаги перед завершением. Грязные, заблокированные и защищённые worktree всегда пропускаются.',
  'triage.closeout.probing': 'Проверка безопасности сессии и worktree…',
  'triage.closeout.scopeBlocked':
    'Рабочая область недоступна или не доверена. Завершение невозможно.',
  'triage.closeout.stepArchiveTitle': 'Архивировать сессию',
  'triage.closeout.stepArchiveReady': (v) =>
    `Архивировать «${v?.['session'] ?? ''}» при простое.`,
  'triage.closeout.stepArchiveAlready':
    'Сессия уже в архиве и будет пропущена.',
  'triage.closeout.stepArchiveUnsupported':
    'Архивирование недоступно для этой области и будет пропущено.',
  'triage.closeout.stepWorktreeTitle': 'Удалить связанный worktree',
  'triage.closeout.stepWorktreeNone': 'С этой сессией не связан worktree.',
  'triage.closeout.stepWorktreeAlreadyRemoved':
    'Связанный worktree уже удалён.',
  'triage.closeout.stepWorktreeClean': (v) =>
    `Чистый worktree ${v?.['path'] ?? ''} будет удалён без --force.`,
  'triage.closeout.stepWorktreeDirty': (v) => {
    const c = v?.['count'] ?? 0;
    return `Пропущено: ${c} ${ruPlural(c, 'несохранённое изменение', 'несохранённых изменения', 'несохранённых изменений')} в ${v?.['path'] ?? ''}.`;
  },
  'triage.closeout.stepWorktreeLocked': (v) =>
    `Пропущено: worktree ${v?.['path'] ?? ''} заблокирован.`,
  'triage.closeout.stepWorktreeProtected': (v) =>
    `Пропущено: ${v?.['path'] ?? ''} — защищённая директория.`,
  'triage.closeout.stepWorktreeStatusUnknown': (v) =>
    `Пропущено: не удалось проверить чистоту ${v?.['path'] ?? ''}.`,
  'triage.closeout.stepWorktreeUnsupported':
    'Пропущено: удаление worktree недоступно для этой области.',
  'triage.closeout.runButton': 'Выполнить завершение',
  'triage.closeout.runningButton': 'Завершение…',
  'triage.closeout.doneButton': 'Готово',
  'triage.closeout.cancelButton': 'Отмена',
  'triage.closeout.statusSucceeded': 'Выполнено',
  'triage.closeout.statusSkipped': 'Пропущено',
  'triage.closeout.statusFailed': 'Ошибка',
  'triage.closeout.resultArchiveSucceeded': 'Сессия архивирована.',
  'triage.closeout.resultArchiveAlready': 'Сессия уже была в архиве.',
  'triage.closeout.resultArchiveFailed': (v) =>
    `Ошибка архивирования: ${v?.['reason'] ?? ''}`,
  'triage.closeout.resultWorktreeRemoved': 'Чистый worktree удалён.',
  'triage.closeout.resultWorktreeDirRemains':
    'Регистрация worktree удалена, но каталог остался на диске.',
  'triage.closeout.resultWorktreeRefused': (v) =>
    `Безопасно пропущено: ${v?.['reason'] ?? ''}`,
  'triage.attention.barRegion': 'Очередь внимания',
  'triage.attention.totalLabel': (v) =>
    `Требуют внимания: ${v?.['count'] ?? 0}`,
  'triage.attention.openQueue': 'Разобрать очередь',
  'triage.attention.openPrTriage': 'Разбор PR',
  'triage.attention.kind.permission': 'Одобрение',
  'triage.attention.kind.question': 'Вопрос',
  'triage.attention.kind.turn_error': 'Ошибка',
  'triage.attention.kind.pr_decision': 'Решения по PR',
  'triage.attention.chipCount': (v) =>
    `${v?.['label'] ?? ''}: ${v?.['count'] ?? 0}`,
  'triage.attention.drawerTitle': 'Очередь внимания',
  'triage.attention.progress': (v) =>
    `${v?.['current'] ?? 0} из ${v?.['total'] ?? 0}`,
  'triage.attention.prev': 'Назад',
  'triage.attention.next': 'Далее',
  'triage.attention.skip': 'Пропустить',
  'triage.attention.close': 'Закрыть',
  'triage.attention.allClearTitle': 'Очередь пуста',
  'triage.attention.allClearBody': 'Все блокирующие пункты обработаны.',
  'triage.attention.allSkippedBody': (v) => {
    const c = v?.['count'] ?? 0;
    return `Пропущено: ${c} ${ruPlural(c, 'пункт', 'пункта', 'пунктов')}.`;
  },
  'triage.attention.restoreSkipped': (v) =>
    `Вернуть пропущенные (${v?.['count'] ?? 0})`,
  'triage.attention.loadingDetail': 'Загрузка актуальных данных…',
  'triage.attention.loadDetailFailed':
    'Не удалось загрузить детали. Повторите или откройте сессию.',
  'triage.attention.retryLoad': 'Повторить',
  'triage.attention.permissionFallbackTitle':
    'Требуется подтверждение инструмента',
  'triage.attention.approve': 'Одобрить',
  'triage.attention.deny': 'Отклонить',
  'triage.attention.submitting': 'Отправка…',
  'triage.attention.voteFailed':
    'Не удалось отправить решение. Повторите или откройте сессию.',
  'triage.attention.alreadyResolved': 'Этот запрос уже обработан.',
  'triage.attention.openSessionAction': 'Открыть сессию',
  'triage.attention.answerInSession': 'Открыть сессию для ответа',
  'triage.attention.inspectErrorInSession': 'Открыть сессию для разбора',
  'triage.attention.questionFallback': 'Сессия ожидает вашего ответа.',
  'triage.attention.errorFallback': 'Последний ход завершился с ошибкой.',
  'triage.attention.prSummary': (v) => `PR №${v?.['number'] ?? ''}`,
  'triage.attention.untitledSession': 'Сессия без названия',
};

export const TRIAGE_MESSAGES_AR: Record<string, MessageEntry> = {
  'triage.nav.prTriage': 'فرز طلبات PR',
  'triage.panel.title': 'غرفة فرز تسليم PR',
  'triage.panel.subtitle': 'طلبات السحب القابلة للتنفيذ عبر مساحات العمل',
  'triage.panel.refreshAll': 'تحديث الكل',
  'triage.panel.refreshingProgress': (v) =>
    `جارٍ التحديث ${v?.['done'] ?? 0}/${v?.['total'] ?? 0}…`,
  'triage.panel.allWorkspaces': 'جميع مساحات العمل',
  'triage.panel.workspaceFilterLabel': 'تصفية حسب مساحة العمل',
  'triage.panel.loading': 'جارٍ تحميل طلبات السحب عبر مساحات العمل…',
  'triage.panel.empty': 'لا توجد طلبات سحب مرتبطة بعد.',
  'triage.panel.emptyFiltered': 'لا توجد طلبات سحب تطابق هذا الفلتر.',
  'triage.panel.openSession': 'فتح الجلسة',
  'triage.panel.openExternal': 'عرض على GitHub',
  'triage.panel.refreshPr': 'تحديث',
  'triage.panel.refreshingPr': 'جارٍ التحديث…',
  'triage.panel.refreshFailed': 'فشل تحديث اللقطة.',
  'triage.panel.worktreeBranch': (v) => `شجرة العمل: ${v?.['branch'] ?? ''}`,
  'triage.panel.snapshotPending': 'بانتظار اللقطة',
  'triage.panel.stateOpen': 'مفتوح',
  'triage.panel.stateMerged': 'مدمج',
  'triage.panel.stateClosed': 'مغلق',
  'triage.panel.bucketFilterLabel': 'تصفية طلبات السحب حسب الفئة',
  'triage.panel.bucket.all': 'الكل',
  'triage.panel.bucket.ready': 'جاهز للدمج',
  'triage.panel.bucket.needs_review': 'يحتاج مراجعة',
  'triage.panel.bucket.ci_failing': 'فشل CI',
  'triage.panel.bucket.behind_or_conflict': 'متأخر أو تعارض',
  'triage.panel.bucket.checks_pending': 'قيد الفحص',
  'triage.panel.bucket.closeout': 'مدمج للإغلاق',
  'triage.panel.closeoutAction': 'إغلاق سريع',
  'triage.panel.batchRefreshFailed': (v) => {
    const c = v?.['count'] ?? 0;
    return `فشل تحديث ${arPlural(c, '0 طلبات PR', 'طلب PR واحد', 'طلبي PR', `${c} طلبات PR`, `${c} طلب PR`, `${c} طلب PR`)}.`;
  },
  'triage.closeout.title': (v) => `إغلاق PR #${v?.['number'] ?? ''}`,
  'triage.closeout.description':
    'راجع الخطوات أدناه قبل التنفيذ. يتم دائماً تخطي أشجار العمل غير النظيفة أو المقفلة أو المحمية.',
  'triage.closeout.probing': 'جارٍ فحص أمان الجلسة وشجرة العمل…',
  'triage.closeout.scopeBlocked':
    'مساحة العمل غير موثوقة أو غير متاحة. تعذر تنفيذ الإغلاق.',
  'triage.closeout.stepArchiveTitle': 'أرشفة الجلسة',
  'triage.closeout.stepArchiveReady': (v) =>
    `أرشفة «${v?.['session'] ?? ''}» عند الخمول.`,
  'triage.closeout.stepArchiveAlready': 'الجلسة مؤرشفة بالفعل وسيتم تخطيها.',
  'triage.closeout.stepArchiveUnsupported':
    'الأرشفة غير متاحة لمساحة العمل هذه وسيتم تخطيها.',
  'triage.closeout.stepWorktreeTitle': 'تنظيف شجرة العمل المرتبطة',
  'triage.closeout.stepWorktreeNone': 'لا توجد شجرة عمل مرتبطة بهذه الجلسة.',
  'triage.closeout.stepWorktreeAlreadyRemoved':
    'تمت إزالة شجرة العمل المرتبطة مسبقاً.',
  'triage.closeout.stepWorktreeClean': (v) =>
    `سيتم حذف شجرة العمل النظيفة ${v?.['path'] ?? ''} بدون --force.`,
  'triage.closeout.stepWorktreeDirty': (v) => {
    const c = v?.['count'] ?? 0;
    return `تم التخطي: يوجد ${arPlural(c, '0 تغييرات', 'تغيير واحد غير محفوظ', 'تغييرين غير محفوظين', `${c} تغييرات غير محفوظة`, `${c} تغييراً غير محفوظ`, `${c} تغيير غير محفوظ`)} في ${v?.['path'] ?? ''}.`;
  },
  'triage.closeout.stepWorktreeLocked': (v) =>
    `تم التخطي: شجرة العمل ${v?.['path'] ?? ''} مقفلة.`,
  'triage.closeout.stepWorktreeProtected': (v) =>
    `تم التخطي: ${v?.['path'] ?? ''} مجلد عمل محمي.`,
  'triage.closeout.stepWorktreeStatusUnknown': (v) =>
    `تم التخطي: تعذر التحقق من نظافة ${v?.['path'] ?? ''}.`,
  'triage.closeout.stepWorktreeUnsupported':
    'تم التخطي: حذف شجرة العمل غير متاح لمساحة العمل هذه.',
  'triage.closeout.runButton': 'تنفيذ الإغلاق',
  'triage.closeout.runningButton': 'جارٍ الإغلاق…',
  'triage.closeout.doneButton': 'تم',
  'triage.closeout.cancelButton': 'إلغاء',
  'triage.closeout.statusSucceeded': 'تم',
  'triage.closeout.statusSkipped': 'تم التخطي',
  'triage.closeout.statusFailed': 'فشل',
  'triage.closeout.resultArchiveSucceeded': 'تمت أرشفة الجلسة.',
  'triage.closeout.resultArchiveAlready': 'كانت الجلسة مؤرشفة بالفعل.',
  'triage.closeout.resultArchiveFailed': (v) =>
    `فشلت الأرشفة: ${v?.['reason'] ?? ''}`,
  'triage.closeout.resultWorktreeRemoved': 'تم حذف شجرة العمل النظيفة.',
  'triage.closeout.resultWorktreeDirRemains':
    'تم إلغاء تسجيل شجرة العمل ولكن المجلد لا يزال على القرص.',
  'triage.closeout.resultWorktreeRefused': (v) =>
    `تم التخطي بأمان: ${v?.['reason'] ?? ''}`,
  'triage.attention.barRegion': 'قائمة بانتظار قراري',
  'triage.attention.totalLabel': (v) => `بانتظار القرار: ${v?.['count'] ?? 0}`,
  'triage.attention.openQueue': 'مراجعة القائمة',
  'triage.attention.openPrTriage': 'فرز PR',
  'triage.attention.kind.permission': 'موافقة',
  'triage.attention.kind.question': 'سؤال',
  'triage.attention.kind.turn_error': 'خطأ',
  'triage.attention.kind.pr_decision': 'قرار PR',
  'triage.attention.chipCount': (v) =>
    `${v?.['label'] ?? ''} (${v?.['count'] ?? 0})`,
  'triage.attention.drawerTitle': 'قائمة بانتظار قراري',
  'triage.attention.progress': (v) =>
    `${v?.['current'] ?? 0} من ${v?.['total'] ?? 0}`,
  'triage.attention.prev': 'السابق',
  'triage.attention.next': 'التالي',
  'triage.attention.skip': 'تخطي',
  'triage.attention.close': 'إغلاق',
  'triage.attention.allClearTitle': 'القائمة فارغة',
  'triage.attention.allClearBody': 'تمت معالجة جميع العناصر المعلقة.',
  'triage.attention.allSkippedBody': (v) => {
    const c = v?.['count'] ?? 0;
    return `تم تخطي ${arPlural(c, '0 عناصر', 'عنصر واحد', 'عنصرين', `${c} عناصر`, `${c} عنصراً`, `${c} عنصر`)} مؤقتاً.`;
  },
  'triage.attention.restoreSkipped': (v) =>
    `استعادة المتخطى (${v?.['count'] ?? 0})`,
  'triage.attention.loadingDetail': 'جارٍ تحميل التفاصيل المباشرة…',
  'triage.attention.loadDetailFailed':
    'تعذر تحميل التفاصيل المباشرة. أعد المحاولة أو افتح الجلسة.',
  'triage.attention.retryLoad': 'إعادة المحاولة',
  'triage.attention.permissionFallbackTitle': 'مطلوب موافقة على الأداة',
  'triage.attention.approve': 'موافقة',
  'triage.attention.deny': 'رفض',
  'triage.attention.submitting': 'جارٍ الإرسال…',
  'triage.attention.voteFailed':
    'فشل إرسال القرار. أعد المحاولة أو افتح الجلسة.',
  'triage.attention.alreadyResolved': 'تمت معالجة هذا الطلب مسبقاً.',
  'triage.attention.openSessionAction': 'فتح الجلسة',
  'triage.attention.answerInSession': 'فتح الجلسة للإجابة',
  'triage.attention.inspectErrorInSession': 'فتح الجلسة للمراجعة',
  'triage.attention.questionFallback': 'تنتظر هذه الجلسة إجابتك.',
  'triage.attention.errorFallback': 'انتهى الدور الأخير بخطأ.',
  'triage.attention.prSummary': (v) => `طلب PR #${v?.['number'] ?? ''}`,
  'triage.attention.untitledSession': 'جلسة بدون عنوان',
};
