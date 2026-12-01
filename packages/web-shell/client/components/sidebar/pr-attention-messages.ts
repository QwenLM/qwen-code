/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

type MessageEntry =
  | string
  | ((vars?: Record<string, string | number>) => string);

export const PR_ATTENTION_MESSAGES_EN: Record<string, MessageEntry> = {
  'sidebar.sessionPrConflict': 'Merge conflict',
  'sidebar.sessionPrCiFailed': 'CI failing',
  'sidebar.sessionPrCiFailedCount': (v) => `CI failing (${v?.['count'] ?? 0})`,
  'sidebar.sessionPrCiFailedMore': (v) => `+${v?.['count'] ?? 0} more`,
  'sidebar.sessionPrApproved': 'Approved',
  'sidebar.sessionPrChangesRequested': 'Changes requested',
  'sidebar.sessionPrReviewRequired': 'Review required',
  'sidebar.sessionPrNewComment': 'New comment',
  'sidebar.sessionPrNewCommentBy': (v) =>
    `New comment by @${v?.['author'] ?? ''}`,
  'sidebar.sessionPrRemoteUpdate': 'Remote commits updated',
  'sidebar.sessionPrRemoteUpdateSha': (v) => `Remote head ${v?.['sha'] ?? ''}`,
  'sidebar.sessionPrUpdatedAt': (v) => `Synced ${v?.['time'] ?? ''}`,
};

export const PR_ATTENTION_MESSAGES_ZH: Record<string, MessageEntry> = {
  'sidebar.sessionPrConflict': '存在冲突',
  'sidebar.sessionPrCiFailed': 'CI 失败',
  'sidebar.sessionPrCiFailedCount': (v) => `CI 失败（${v?.['count'] ?? 0}）`,
  'sidebar.sessionPrCiFailedMore': (v) => `另有 ${v?.['count'] ?? 0} 项`,
  'sidebar.sessionPrApproved': '已批准',
  'sidebar.sessionPrChangesRequested': '需要修改',
  'sidebar.sessionPrReviewRequired': '待评审',
  'sidebar.sessionPrNewComment': '有新评论',
  'sidebar.sessionPrNewCommentBy': (v) => `新评论（@${v?.['author'] ?? ''}）`,
  'sidebar.sessionPrRemoteUpdate': '远端有新提交',
  'sidebar.sessionPrRemoteUpdateSha': (v) => `远端提交 ${v?.['sha'] ?? ''}`,
  'sidebar.sessionPrUpdatedAt': (v) => `同步于 ${v?.['time'] ?? ''}`,
};

export const PR_ATTENTION_MESSAGES_RU: Record<string, MessageEntry> = {
  'sidebar.sessionPrConflict': 'Конфликт слияния',
  'sidebar.sessionPrCiFailed': 'Ошибка CI',
  'sidebar.sessionPrCiFailedCount': (v) => `Ошибка CI (${v?.['count'] ?? 0})`,
  'sidebar.sessionPrCiFailedMore': (v) => `и ещё ${v?.['count'] ?? 0}`,
  'sidebar.sessionPrApproved': 'Одобрено',
  'sidebar.sessionPrChangesRequested': 'Требуются правки',
  'sidebar.sessionPrReviewRequired': 'Требуется ревью',
  'sidebar.sessionPrNewComment': 'Новый комментарий',
  'sidebar.sessionPrNewCommentBy': (v) =>
    `Новый комментарий от @${v?.['author'] ?? ''}`,
  'sidebar.sessionPrRemoteUpdate': 'Удалённые коммиты обновлены',
  'sidebar.sessionPrRemoteUpdateSha': (v) =>
    `Удалённый head ${v?.['sha'] ?? ''}`,
  'sidebar.sessionPrUpdatedAt': (v) => `Синхронизировано ${v?.['time'] ?? ''}`,
};
