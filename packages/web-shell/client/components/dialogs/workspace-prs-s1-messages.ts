/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

type MessageEntry =
  | string
  | ((vars?: Record<string, string | number>) => string);

export const WORKSPACE_PRS_S1_MESSAGES_EN: Record<string, MessageEntry> = {
  'githubPrs.refresh': 'Refresh',
  'githubPrs.refreshing': 'Refreshing…',
  'githubPrs.retry': 'Retry',
  'githubPrs.updatedAt': (v) => `Updated ${v?.['time'] ?? ''}`,
  'githubPrs.refreshFailed': 'Failed to refresh pull requests',
};
export const WORKSPACE_PRS_S1_MESSAGES_JA: Record<string, MessageEntry> = {
  'githubPrs.refresh': '更新',
  'githubPrs.refreshing': '更新中…',
  'githubPrs.retry': '再試行',
  'githubPrs.updatedAt': (v) => `更新: ${v?.['time'] ?? ''}`,
  'githubPrs.refreshFailed': 'プルリクエストを更新できませんでした',
};

export const WORKSPACE_PRS_S1_MESSAGES_ZH: Record<string, MessageEntry> = {
  'githubPrs.refresh': '刷新',
  'githubPrs.refreshing': '正在刷新…',
  'githubPrs.retry': '重试',
  'githubPrs.updatedAt': (v) => `更新于 ${v?.['time'] ?? ''}`,
  'githubPrs.refreshFailed': '刷新拉取请求失败',
};

export const WORKSPACE_PRS_S1_MESSAGES_ZH_TW: Record<string, MessageEntry> = {
  'githubPrs.refresh': '重新整理',
  'githubPrs.refreshing': '正在重新整理…',
  'githubPrs.retry': '重試',
  'githubPrs.updatedAt': (v) => `更新於 ${v?.['time'] ?? ''}`,
  'githubPrs.refreshFailed': '重新整理拉取請求失敗',
};

export const WORKSPACE_PRS_S1_MESSAGES_RU: Record<string, MessageEntry> = {
  'githubPrs.refresh': 'Обновить',
  'githubPrs.refreshing': 'Обновление…',
  'githubPrs.retry': 'Повторить',
  'githubPrs.updatedAt': (v) => `Обновлено ${v?.['time'] ?? ''}`,
  'githubPrs.refreshFailed': 'Не удалось обновить запросы на слияние',
};

export const WORKSPACE_PRS_S1_MESSAGES_AR: Record<string, MessageEntry> = {
  'githubPrs.refresh': 'تحديث',
  'githubPrs.refreshing': 'جارٍ التحديث…',
  'githubPrs.retry': 'إعادة المحاولة',
  'githubPrs.updatedAt': (v) => `تم التحديث ${v?.['time'] ?? ''}`,
  'githubPrs.refreshFailed': 'فشل تحديث طلبات السحب',
};
