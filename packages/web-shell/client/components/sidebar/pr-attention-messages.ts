/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

type MessageEntry =
  | string
  | ((vars?: Record<string, string | number>) => string);

export const PR_ATTENTION_MESSAGES_EN: Record<string, MessageEntry> = {
  'autofixPr.action.start': 'Watch and fix',
  'autofixPr.action.startHint': (v) =>
    `Watch PR #${v?.['number'] ?? ''} in a new session to automatically fix CI failures, address review feedback, and resolve merge conflicts`,
  'autofixPr.action.startInSessionHint': (v) =>
    `Watch PR #${v?.['number'] ?? ''} in this session to automatically fix CI failures, address review feedback, and resolve merge conflicts`,
  'autofixPr.menu.start': (v) =>
    `Watch and fix PR #${v?.['number'] ?? ''} in this session`,
  'sessionWatch.short.watching': 'Watch',
  'sessionWatch.short.fixing': 'Fix',
  'sessionWatch.short.retrying': 'Retry',
  'sessionWatch.short.overdue': 'Late',
  'sessionWatch.short.pending': 'Wait',
  'sessionWatch.short.unknown': 'N/A',
  'sessionWatch.watching': 'Watching',
  'sessionWatch.fixing': 'Fixing',
  'sessionWatch.retrying': 'Retry due',
  'sessionWatch.needsHuman': (v) => `Human ${v?.['count'] ?? 0}`,
  'sessionWatch.overdue': 'Overdue',
  'sessionWatch.pending': 'First check',
  'sessionWatch.unknown': 'Watch ?',
  'sessionWatch.unavailable': 'Watch refresh failed; status may be stale',
  'sidebar.sessionPrStateDraft': 'Draft',
  'sidebar.sessionPrConflict': 'Merge conflict',
  'sidebar.sessionPrCiFailed': 'CI failing',
  'sidebar.sessionPrCiFailedCount': (v) => `CI failing (${v?.['count'] ?? 0})`,
  'sidebar.sessionPrCiFailedMore': (v) => `+${v?.['count'] ?? 0} more`,
  'sidebar.sessionPrCiPending': 'Checks pending',
  'sidebar.sessionPrRefresh': 'Refresh',
  'sidebar.sessionPrRefreshing': 'Refreshing…',
  'sidebar.sessionPrRefreshFor': (v) => `Refresh PR #${v?.['number'] ?? ''}`,
  'sidebar.sessionPrRefreshingFor': (v) =>
    `Refreshing PR #${v?.['number'] ?? ''}`,
  'sidebar.sessionPrRefreshFailed':
    'Refresh failed. Showing the previous snapshot.',
  'sidebar.sessionPrCiPendingCount': (v) =>
    `Checks pending (${v?.['count'] ?? 0})`,
  'sidebar.sessionPrUnresolvedThreads': (v) =>
    v?.['count'] === 1
      ? '1 unresolved review thread'
      : `${v?.['count'] ?? 0} unresolved review threads`,
  'sidebar.sessionPrUnresolvedThreadsOverflow': (v) =>
    `${v?.['count'] ?? 0}+ unresolved review threads`,
  'sidebar.sessionPrReadyToMerge': 'Ready to merge',
  'sidebar.sessionPrBehindBase': 'Branch behind base',
  'sidebar.sessionPrMergeBlocked': 'Blocked by merge rules',
  'sidebar.sessionPrApproved': 'Approved',
  'sidebar.sessionPrApprovedCount': (v) => `Approved (${v?.['count'] ?? 0})`,
  'sidebar.sessionPrApprovedMore': (v) => `+${v?.['count'] ?? 0} more`,
  'sidebar.sessionPrChangesRequested': 'Changes requested',
  'sidebar.sessionPrReviewRequired': 'Review required',
  'sidebar.sessionPrNewComment': 'New comment',
  'sidebar.sessionPrNewCommentAt': (v) => `New comment · ${v?.['time'] ?? ''}`,
  'sidebar.sessionPrNewCommentBy': (v) =>
    `New comment by @${v?.['author'] ?? ''}`,
  'sidebar.sessionPrNewCommentByAt': (v) =>
    `New comment by @${v?.['author'] ?? ''} · ${v?.['time'] ?? ''}`,
  'sidebar.sessionPrCommentsUnavailable': 'Comments unavailable',
  'sidebar.sessionPrCommentsSyncedAt': (v) =>
    `Comments synced ${v?.['time'] ?? ''}`,
  'sidebar.sessionPrRemoteUpdate': 'Remote commits updated',
  'sidebar.sessionPrRemoteUpdateSha': (v) => `Remote head ${v?.['sha'] ?? ''}`,
  'sidebar.sessionPrUpdatedAt': (v) => `Synced ${v?.['time'] ?? ''}`,
  'sidebar.sessionPrOtherHeading': 'Other PRs',
  'sidebar.sessionPrCompletedCount': (v) =>
    `Merged / closed PRs (${v?.['count'] ?? 0})`,
};

export const PR_ATTENTION_MESSAGES_ZH: Record<string, MessageEntry> = {
  'autofixPr.action.start': '监视并修复',
  'autofixPr.action.startHint': (v) =>
    `在新会话中持续监视 PR #${v?.['number'] ?? ''}，自动修复 CI 失败、处理评审意见并解决合并冲突`,
  'autofixPr.action.startInSessionHint': (v) =>
    `在本会话中持续监视 PR #${v?.['number'] ?? ''}，自动修复 CI 失败、处理评审意见并解决合并冲突`,
  'autofixPr.menu.start': (v) =>
    `在本会话中监视并修复 PR #${v?.['number'] ?? ''}`,
  'sessionWatch.short.watching': '监视',
  'sessionWatch.short.fixing': '修复',
  'sessionWatch.short.retrying': '重试',
  'sessionWatch.short.overdue': '超期',
  'sessionWatch.short.pending': '待查',
  'sessionWatch.short.unknown': '未知',
  'sessionWatch.watching': '监视中',
  'sessionWatch.fixing': '修复中',
  'sessionWatch.retrying': '待重试',
  'sessionWatch.needsHuman': (v) => `人工 ${v?.['count'] ?? 0}`,
  'sessionWatch.overdue': '超期未查',
  'sessionWatch.pending': '待首查',
  'sessionWatch.unknown': '监视未知',
  'sessionWatch.unavailable': '监视状态刷新失败，数据可能已过期',
  'sidebar.sessionPrStateDraft': '草稿',
  'sidebar.sessionPrConflict': '存在冲突',
  'sidebar.sessionPrCiFailed': 'CI 失败',
  'sidebar.sessionPrCiFailedCount': (v) => `CI 失败（${v?.['count'] ?? 0}）`,
  'sidebar.sessionPrCiFailedMore': (v) => `另有 ${v?.['count'] ?? 0} 项`,
  'sidebar.sessionPrCiPending': '检查待完成',
  'sidebar.sessionPrRefresh': '刷新',
  'sidebar.sessionPrRefreshing': '正在刷新…',
  'sidebar.sessionPrRefreshFor': (v) => `刷新 PR #${v?.['number'] ?? ''}`,
  'sidebar.sessionPrRefreshingFor': (v) =>
    `正在刷新 PR #${v?.['number'] ?? ''}`,
  'sidebar.sessionPrRefreshFailed': '刷新失败，仍显示上一份快照。',
  'sidebar.sessionPrCiPendingCount': (v) =>
    `检查待完成（${v?.['count'] ?? 0}）`,
  'sidebar.sessionPrUnresolvedThreads': (v) =>
    `${v?.['count'] ?? 0} 条未解决行内评论`,
  'sidebar.sessionPrUnresolvedThreadsOverflow': (v) =>
    `${v?.['count'] ?? 0}+ 条未解决行内评论`,
  'sidebar.sessionPrReadyToMerge': '可合并',
  'sidebar.sessionPrBehindBase': '分支落后于目标分支',
  'sidebar.sessionPrMergeBlocked': '被合并规则阻断',
  'sidebar.sessionPrApproved': '已批准',
  'sidebar.sessionPrApprovedCount': (v) => `已批准（${v?.['count'] ?? 0}）`,
  'sidebar.sessionPrApprovedMore': (v) => `另有 ${v?.['count'] ?? 0} 人`,
  'sidebar.sessionPrChangesRequested': '需要修改',
  'sidebar.sessionPrReviewRequired': '待评审',
  'sidebar.sessionPrNewComment': '有新评论',
  'sidebar.sessionPrNewCommentAt': (v) => `有新评论 · ${v?.['time'] ?? ''}`,
  'sidebar.sessionPrNewCommentBy': (v) => `新评论（@${v?.['author'] ?? ''}）`,
  'sidebar.sessionPrNewCommentByAt': (v) =>
    `新评论（@${v?.['author'] ?? ''} · ${v?.['time'] ?? ''}）`,
  'sidebar.sessionPrCommentsUnavailable': '评论状态暂不可用',
  'sidebar.sessionPrCommentsSyncedAt': (v) => `评论同步于 ${v?.['time'] ?? ''}`,
  'sidebar.sessionPrRemoteUpdate': '远端有新提交',
  'sidebar.sessionPrRemoteUpdateSha': (v) => `远端提交 ${v?.['sha'] ?? ''}`,
  'sidebar.sessionPrUpdatedAt': (v) => `同步于 ${v?.['time'] ?? ''}`,
  'sidebar.sessionPrOtherHeading': '其他 PR',
  'sidebar.sessionPrCompletedCount': (v) =>
    `已合入 / 已关闭 PR（${v?.['count'] ?? 0}）`,
};

export const PR_ATTENTION_MESSAGES_RU: Record<string, MessageEntry> = {
  'autofixPr.action.start': 'Следить и исправлять',
  'autofixPr.action.startHint': (v) =>
    `Следить за PR #${v?.['number'] ?? ''} в новой сессии, автоматически исправлять ошибки CI, обрабатывать замечания и разрешать конфликты слияния`,
  'autofixPr.action.startInSessionHint': (v) =>
    `Следить за PR #${v?.['number'] ?? ''} в этой сессии, автоматически исправлять ошибки CI, обрабатывать замечания и разрешать конфликты слияния`,
  'autofixPr.menu.start': (v) =>
    `Следить за PR #${v?.['number'] ?? ''} и исправлять его в этой сессии`,
  'sessionWatch.short.watching': 'Слеж.',
  'sessionWatch.short.fixing': 'Испр.',
  'sessionWatch.short.retrying': 'Ещё',
  'sessionWatch.short.overdue': 'Позд.',
  'sessionWatch.short.pending': 'Ждём',
  'sessionWatch.short.unknown': 'Н/Д',
  'sessionWatch.watching': 'Слежение',
  'sessionWatch.fixing': 'Исправл.',
  'sessionWatch.retrying': 'Повтор',
  'sessionWatch.needsHuman': (v) => `Вам: ${v?.['count'] ?? 0}`,
  'sessionWatch.overdue': 'Задержка',
  'sessionWatch.pending': 'Ожидание',
  'sessionWatch.unknown': 'Нет данных',
  'sessionWatch.unavailable':
    'Ошибка обновления наблюдения, данные могут устареть',
  'sidebar.sessionPrStateDraft': 'Черновик',
  'sidebar.sessionPrConflict': 'Конфликт слияния',
  'sidebar.sessionPrCiFailed': 'Ошибка CI',
  'sidebar.sessionPrCiFailedCount': (v) => `Ошибка CI (${v?.['count'] ?? 0})`,
  'sidebar.sessionPrCiFailedMore': (v) => `и ещё ${v?.['count'] ?? 0}`,
  'sidebar.sessionPrCiPending': 'Проверки ожидаются',
  'sidebar.sessionPrRefresh': 'Обновить',
  'sidebar.sessionPrRefreshing': 'Обновление…',
  'sidebar.sessionPrRefreshFor': (v) => `Обновить PR №${v?.['number'] ?? ''}`,
  'sidebar.sessionPrRefreshingFor': (v) =>
    `Обновление PR №${v?.['number'] ?? ''}`,
  'sidebar.sessionPrRefreshFailed':
    'Не удалось обновить. Показан предыдущий снимок.',
  'sidebar.sessionPrCiPendingCount': (v) =>
    `Проверки ожидаются (${v?.['count'] ?? 0})`,
  'sidebar.sessionPrUnresolvedThreads': (v) =>
    `Неразрешённых веток ревью: ${v?.['count'] ?? 0}`,
  'sidebar.sessionPrUnresolvedThreadsOverflow': (v) =>
    `Неразрешённых веток ревью: ${v?.['count'] ?? 0}+`,
  'sidebar.sessionPrReadyToMerge': 'Готово к слиянию',
  'sidebar.sessionPrBehindBase': 'Ветка отстаёт от базовой',
  'sidebar.sessionPrMergeBlocked': 'Заблокировано правилами слияния',
  'sidebar.sessionPrApproved': 'Одобрено',
  'sidebar.sessionPrApprovedCount': (v) => `Одобрено (${v?.['count'] ?? 0})`,
  'sidebar.sessionPrApprovedMore': (v) => `и ещё ${v?.['count'] ?? 0}`,
  'sidebar.sessionPrChangesRequested': 'Требуются правки',
  'sidebar.sessionPrReviewRequired': 'Требуется ревью',
  'sidebar.sessionPrNewComment': 'Новый комментарий',
  'sidebar.sessionPrNewCommentAt': (v) =>
    `Новый комментарий · ${v?.['time'] ?? ''}`,
  'sidebar.sessionPrNewCommentBy': (v) =>
    `Новый комментарий от @${v?.['author'] ?? ''}`,
  'sidebar.sessionPrNewCommentByAt': (v) =>
    `Новый комментарий от @${v?.['author'] ?? ''} · ${v?.['time'] ?? ''}`,
  'sidebar.sessionPrCommentsUnavailable': 'Комментарии недоступны',
  'sidebar.sessionPrCommentsSyncedAt': (v) =>
    `Комментарии обновлены ${v?.['time'] ?? ''}`,
  'sidebar.sessionPrRemoteUpdate': 'Удалённые коммиты обновлены',
  'sidebar.sessionPrRemoteUpdateSha': (v) =>
    `Удалённый head ${v?.['sha'] ?? ''}`,
  'sidebar.sessionPrUpdatedAt': (v) => `Синхронизировано ${v?.['time'] ?? ''}`,
  'sidebar.sessionPrOtherHeading': 'Другие PR',
  'sidebar.sessionPrCompletedCount': (v) =>
    `Слитые и закрытые PR (${v?.['count'] ?? 0})`,
};
