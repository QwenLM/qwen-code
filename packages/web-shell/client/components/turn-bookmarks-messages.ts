/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { ruPlural } from '../utils/plural.js';

type MessageEntry =
  | string
  | ((vars?: Record<string, string | number>) => string);

export const TURN_BOOKMARKS_MESSAGES_EN: Record<string, MessageEntry> = {
  'timeline.bookmarked': 'Bookmarked',
  'timeline.addBookmark': 'Add bookmark',
  'timeline.removeBookmark': 'Remove bookmark',
  'timeline.bookmarkToggle': 'Bookmark',
  'timeline.bookmarkAdded': 'Bookmark added',
  'timeline.bookmarkRemoved': 'Bookmark removed',
  'timeline.bookmarkUpdateFailed':
    'Failed to update bookmark. Please try again.',
  'timeline.bookmarksCount': (v) => {
    const count = v?.['count'] ?? 0;
    return `${count} ${count === 1 ? 'bookmark' : 'bookmarks'}`;
  },
  'timeline.filterBookmarks': 'Show bookmarked turns only',
  'timeline.showAllTurns': 'Show all turns',
};
export const TURN_BOOKMARKS_MESSAGES_JA: Record<string, MessageEntry> = {
  'timeline.bookmarked': 'ブックマーク済み',
  'timeline.addBookmark': 'ブックマークを追加',
  'timeline.removeBookmark': 'ブックマークを削除',
  'timeline.bookmarkToggle': 'ブックマーク',
  'timeline.bookmarkAdded': 'ブックマークを追加しました',
  'timeline.bookmarkRemoved': 'ブックマークを削除しました',
  'timeline.bookmarkUpdateFailed':
    'ブックマークを更新できませんでした。もう一度お試しください。',
  'timeline.bookmarksCount': (v) => `${v?.['count'] ?? 0} 件のブックマーク`,
  'timeline.filterBookmarks': 'ブックマークしたターンのみ表示',
  'timeline.showAllTurns': 'すべてのターンを表示',
};

export const TURN_BOOKMARKS_MESSAGES_ZH: Record<string, MessageEntry> = {
  'timeline.bookmarked': '已收藏',
  'timeline.addBookmark': '添加书签',
  'timeline.removeBookmark': '取消书签',
  'timeline.bookmarkToggle': '收藏',
  'timeline.bookmarkAdded': '已收藏',
  'timeline.bookmarkRemoved': '已取消收藏',
  'timeline.bookmarkUpdateFailed': '更新书签失败，请重试。',
  'timeline.bookmarksCount': (v) => `${v?.['count'] ?? 0} 条书签`,
  'timeline.filterBookmarks': '仅看本章书签',
  'timeline.showAllTurns': '显示本章全部轮次',
};

export const TURN_BOOKMARKS_MESSAGES_ZH_TW: Record<string, MessageEntry> = {
  'timeline.bookmarked': '已收藏',
  'timeline.addBookmark': '加入書籤',
  'timeline.removeBookmark': '移除書籤',
  'timeline.bookmarkToggle': '書籤',
  'timeline.bookmarkAdded': '已加入書籤',
  'timeline.bookmarkRemoved': '已移除書籤',
  'timeline.bookmarkUpdateFailed': '更新書籤失敗，請重試。',
  'timeline.bookmarksCount': (v) => `${v?.['count'] ?? 0} 筆書籤`,
  'timeline.filterBookmarks': '僅顯示本章書籤',
  'timeline.showAllTurns': '顯示本章全部輪次',
};

export const TURN_BOOKMARKS_MESSAGES_RU: Record<string, MessageEntry> = {
  'timeline.bookmarked': 'В закладках',
  'timeline.addBookmark': 'Добавить закладку',
  'timeline.removeBookmark': 'Удалить закладку',
  'timeline.bookmarkToggle': 'Закладка',
  'timeline.bookmarkAdded': 'Закладка добавлена',
  'timeline.bookmarkRemoved': 'Закладка удалена',
  'timeline.bookmarkUpdateFailed':
    'Не удалось обновить закладку. Повторите попытку.',
  'timeline.bookmarksCount': (v) =>
    `${v?.['count'] ?? 0} ${ruPlural(v?.['count'], 'закладка', 'закладки', 'закладок')}`,
  'timeline.filterBookmarks': 'Показать только закладки',
  'timeline.showAllTurns': 'Показать все ходы',
};

export const TURN_BOOKMARKS_MESSAGES_AR: Record<string, MessageEntry> = {
  'timeline.bookmarked': 'محفوظ في الإشارات',
  'timeline.addBookmark': 'إضافة إشارة مرجعية',
  'timeline.removeBookmark': 'إزالة الإشارة المرجعية',
  'timeline.bookmarkToggle': 'إشارة مرجعية',
  'timeline.bookmarkAdded': 'تمت إضافة الإشارة المرجعية',
  'timeline.bookmarkRemoved': 'تمت إزالة الإشارة المرجعية',
  'timeline.bookmarkUpdateFailed':
    'تعذر تحديث الإشارة المرجعية. يُرجى المحاولة مرة أخرى.',
  'timeline.bookmarksCount': (v) => `الإشارات المرجعية (${v?.['count'] ?? 0})`,
  'timeline.filterBookmarks': 'عرض الإشارات المرجعية فقط',
  'timeline.showAllTurns': 'عرض جميع الجولات',
};
