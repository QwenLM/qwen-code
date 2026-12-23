/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { arPlural, plural, ruPlural } from '../../utils/plural.js';

type MessageEntry =
  | string
  | ((vars?: Record<string, string | number>) => string);

export const ARCHIVED_SESSIONS_MESSAGES_EN: Record<string, MessageEntry> = {
  'sidebar.archiveFilterAndSort': 'Filter and sort archived conversations',
  'sidebar.archiveType': 'Type',
  'sidebar.archiveTypeAll': 'All conversations',
  'sidebar.archiveTypeLocal': 'Local',
  'sidebar.archiveTypeCloud': 'Cloud',
  'sidebar.archivedSearchPlaceholder': 'Search archived conversations',
  'sidebar.clearSearch': 'Clear search',
  'sidebar.sortArchived': 'Archived',
  'sidebar.sortUpdated': 'Updated',
  'sidebar.sortCreated': 'Created',
  'sidebar.sortAlphabetical': 'Alphabetical',
  'sidebar.archivedAtLabel': (v) => `Archived ${v?.['time'] ?? ''}`.trim(),
  'sidebar.updatedAtLabel': (v) => `Updated ${v?.['time'] ?? ''}`.trim(),
  'sidebar.createdAtLabel': (v) => `Created ${v?.['time'] ?? ''}`.trim(),
  'sidebar.lastQuestionAtLabel': (v) =>
    `Last question ${v?.['time'] ?? ''}`.trim(),
  'sidebar.allWorkspaces': 'All workspaces',
  'sidebar.archivedCount': (v) => plural(v?.['count'], 'conversation'),
  'sidebar.archivedCountMore': (v) => `${v?.['count'] ?? 0}+ conversations`,
  'sidebar.archivedLoadMore': 'Load more',
  'sidebar.archivedFilteredEmpty': 'No matching archived conversations.',
  'sidebar.archivedWorkspaceEmpty':
    'No archived conversations in this workspace.',
  'sidebar.clearFilters': 'Clear filters',
  'sidebar.showAllWorkspaces': 'Show all workspaces',
  'sidebar.archivedPaginationHint':
    'Sorting applies to loaded conversations in each workspace. Load more to include older items.',
};
export const ARCHIVED_SESSIONS_MESSAGES_JA: Record<string, MessageEntry> = {
  'sidebar.archiveFilterAndSort': 'アーカイブした会話をフィルター・並べ替え',
  'sidebar.archiveType': '種類',
  'sidebar.archiveTypeAll': 'すべての会話',
  'sidebar.archiveTypeLocal': 'ローカル',
  'sidebar.archiveTypeCloud': 'クラウド',
  'sidebar.archivedSearchPlaceholder': 'アーカイブした会話を検索',
  'sidebar.clearSearch': '検索をクリア',
  'sidebar.sortArchived': 'アーカイブ済み',
  'sidebar.sortUpdated': '更新済み',
  'sidebar.sortCreated': '作成済み',
  'sidebar.sortAlphabetical': 'アルファベット順',
  'sidebar.archivedAtLabel': (v) => `アーカイブ: ${v?.['time'] ?? ''}`.trim(),
  'sidebar.updatedAtLabel': (v) => `更新: ${v?.['time'] ?? ''}`.trim(),
  'sidebar.createdAtLabel': (v) => `作成: ${v?.['time'] ?? ''}`.trim(),
  'sidebar.lastQuestionAtLabel': (v) =>
    `最後の質問: ${v?.['time'] ?? ''}`.trim(),
  'sidebar.allWorkspaces': 'すべてのワークスペース',
  'sidebar.archivedCount': (v) => `${v?.['count'] ?? 0} 会話`,
  'sidebar.archivedCountMore': (v) => `${v?.['count'] ?? 0}+ 件の会話`,
  'sidebar.archivedLoadMore': 'さらに読み込む',
  'sidebar.archivedFilteredEmpty': '一致するアーカイブ済み会話はありません。',
  'sidebar.archivedWorkspaceEmpty':
    'このワークスペースにアーカイブされた会話はありません。',
  'sidebar.clearFilters': 'フィルターをクリア',
  'sidebar.showAllWorkspaces': 'すべてのワークスペースを表示',
  'sidebar.archivedPaginationHint':
    '並べ替えは、各ワークスペースで読み込まれた会話に適用されます。古い項目を含めるには、さらに読み込んでください。',
};

export const ARCHIVED_SESSIONS_MESSAGES_ZH: Record<string, MessageEntry> = {
  'sidebar.archiveFilterAndSort': '筛选与排序已归档对话',
  'sidebar.archiveType': '类型',
  'sidebar.archiveTypeAll': '全部对话',
  'sidebar.archiveTypeLocal': '本地',
  'sidebar.archiveTypeCloud': '云端',
  'sidebar.archivedSearchPlaceholder': '搜索已归档对话',
  'sidebar.clearSearch': '清除搜索',
  'sidebar.sortArchived': '归档时间',
  'sidebar.sortUpdated': '更新时间',
  'sidebar.sortCreated': '创建时间',
  'sidebar.sortAlphabetical': '按名称排序',
  'sidebar.archivedAtLabel': (v) => `归档于 ${v?.['time'] ?? ''}`.trim(),
  'sidebar.updatedAtLabel': (v) => `更新于 ${v?.['time'] ?? ''}`.trim(),
  'sidebar.createdAtLabel': (v) => `创建于 ${v?.['time'] ?? ''}`.trim(),
  'sidebar.lastQuestionAtLabel': (v) =>
    `最后提问于 ${v?.['time'] ?? ''}`.trim(),
  'sidebar.allWorkspaces': '全部工作区',
  'sidebar.archivedCount': (v) => `${v?.['count'] ?? 0} 个会话`,
  'sidebar.archivedCountMore': (v) => `${v?.['count'] ?? 0}+ 个会话`,
  'sidebar.archivedLoadMore': '加载更多',
  'sidebar.archivedFilteredEmpty': '没有匹配的已归档对话。',
  'sidebar.archivedWorkspaceEmpty': '该工作区没有已归档对话。',
  'sidebar.clearFilters': '清除筛选',
  'sidebar.showAllWorkspaces': '显示全部工作区',
  'sidebar.archivedPaginationHint':
    '排序仅应用于各工作区当前已加载的对话，点击“加载更多”以包含更早的条目。',
};

export const ARCHIVED_SESSIONS_MESSAGES_RU: Record<string, MessageEntry> = {
  'sidebar.archiveFilterAndSort': 'Фильтрация и сортировка архивных диалогов',
  'sidebar.archiveType': 'Тип',
  'sidebar.archiveTypeAll': 'Все диалоги',
  'sidebar.archiveTypeLocal': 'Локальные',
  'sidebar.archiveTypeCloud': 'Облачные',
  'sidebar.archivedSearchPlaceholder': 'Поиск в архивных диалогах',
  'sidebar.clearSearch': 'Очистить поиск',
  'sidebar.sortArchived': 'По дате архивации',
  'sidebar.sortUpdated': 'По обновлению',
  'sidebar.sortCreated': 'По дате создания',
  'sidebar.sortAlphabetical': 'По алфавиту',
  'sidebar.archivedAtLabel': (v) => `В архиве: ${v?.['time'] ?? ''}`.trim(),
  'sidebar.updatedAtLabel': (v) => `Обновлено: ${v?.['time'] ?? ''}`.trim(),
  'sidebar.createdAtLabel': (v) => `Создано: ${v?.['time'] ?? ''}`.trim(),
  'sidebar.lastQuestionAtLabel': (v) =>
    `Последний вопрос: ${v?.['time'] ?? ''}`.trim(),
  'sidebar.allWorkspaces': 'Все рабочие области',
  'sidebar.archivedCount': (v) =>
    ruPlural(v?.['count'], 'диалог', 'диалога', 'диалогов'),
  'sidebar.archivedCountMore': (v) => `${v?.['count'] ?? 0}+ диалогов`,
  'sidebar.archivedLoadMore': 'Загрузить ещё',
  'sidebar.archivedFilteredEmpty': 'Подходящих архивных диалогов не найдено.',
  'sidebar.archivedWorkspaceEmpty':
    'В этой рабочей области нет архивных диалогов.',
  'sidebar.clearFilters': 'Сбросить фильтры',
  'sidebar.showAllWorkspaces': 'Показать все рабочие области',
  'sidebar.archivedPaginationHint':
    'Сортировка применяется к загруженным диалогам в каждой рабочей области. Загрузите ещё, чтобы включить более ранние.',
};

export const ARCHIVED_SESSIONS_MESSAGES_AR: Record<string, MessageEntry> = {
  'sidebar.archiveFilterAndSort': 'تصفية وفرز المحادثات المؤرشفة',
  'sidebar.archiveType': 'النوع',
  'sidebar.archiveTypeAll': 'كل المحادثات',
  'sidebar.archiveTypeLocal': 'محلي',
  'sidebar.archiveTypeCloud': 'سحابي',
  'sidebar.archivedSearchPlaceholder': 'البحث في المحادثات المؤرشفة',
  'sidebar.clearSearch': 'مسح البحث',
  'sidebar.sortArchived': 'تاريخ الأرشفة',
  'sidebar.sortUpdated': 'تاريخ التحديث',
  'sidebar.sortCreated': 'تاريخ الإنشاء',
  'sidebar.sortAlphabetical': 'أبجديًا',
  'sidebar.archivedAtLabel': (v) => `أُرشفت في ${v?.['time'] ?? ''}`.trim(),
  'sidebar.updatedAtLabel': (v) => `حُدّثت في ${v?.['time'] ?? ''}`.trim(),
  'sidebar.createdAtLabel': (v) => `أُنشئت في ${v?.['time'] ?? ''}`.trim(),
  'sidebar.lastQuestionAtLabel': (v) =>
    `آخر سؤال في ${v?.['time'] ?? ''}`.trim(),
  'sidebar.allWorkspaces': 'كل مساحات العمل',
  'sidebar.archivedCount': (v) => {
    const c = v?.['count'] ?? 0;
    return arPlural(
      c,
      '0 محادثات',
      'محادثة واحدة',
      'محادثتان',
      `${c} محادثات`,
      `${c} محادثة`,
      `${c} محادثة`,
    );
  },
  'sidebar.archivedCountMore': (v) => `${v?.['count'] ?? 0}+ محادثة`,
  'sidebar.archivedLoadMore': 'تحميل المزيد',
  'sidebar.archivedFilteredEmpty': 'لا توجد محادثات مؤرشفة مطابقة.',
  'sidebar.archivedWorkspaceEmpty':
    'لا توجد محادثات مؤرشفة في مساحة العمل هذه.',
  'sidebar.clearFilters': 'مسح عوامل التصفية',
  'sidebar.showAllWorkspaces': 'عرض كل مساحات العمل',
  'sidebar.archivedPaginationHint':
    'ينطبق الفرز على المحادثات المحمّلة في كل مساحة عمل. حمّل المزيد لتضمين العناصر الأقدم.',
};
