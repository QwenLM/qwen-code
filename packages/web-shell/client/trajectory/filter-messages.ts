/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { ruPlural } from '../utils/plural.js';

type FilterMessage =
  | string
  | ((vars?: Record<string, string | number>) => string);

function recordNoun(count: string | number | undefined) {
  return Number(count ?? 0) === 1 ? 'record' : 'records';
}

export const TRAJECTORY_FILTER_MESSAGES_EN: Record<string, FilterMessage> = {
  'trajectory.filter.search': 'Search loaded records…',
  'trajectory.filter.type': 'Record type',
  'trajectory.filter.type.all': 'All types',
  'trajectory.filter.type.request': 'Requests',
  'trajectory.filter.type.tool': 'Tools',
  'trajectory.filter.type.user': 'User input',
  'trajectory.filter.type.message': 'Messages',
  'trajectory.filter.type.other': 'Other',
  'trajectory.filter.status': 'Execution status',
  'trajectory.filter.status.all': 'All statuses',
  'trajectory.filter.status.success': 'Success',
  'trajectory.filter.status.error': 'Failed',
  'trajectory.filter.status.cancelled': 'Cancelled',
  'trajectory.filter.status.running': 'In progress',
  'trajectory.filter.status.unknown': 'Unknown',
  'trajectory.filter.count': (v) =>
    `${v?.count ?? 0} ${Number(v?.count ?? 0) === 1 ? 'match' : 'matches'}`,
  'trajectory.filter.position': (v) =>
    `${v?.position ?? 0} of ${v?.count ?? 0}`,
  'trajectory.filter.button': 'Filter',
  'trajectory.filter.active': (v) => `${v?.count ?? 0} active`,
  'trajectory.filter.clearSearch': 'Clear search',
  'trajectory.filter.previous': 'Previous',
  'trajectory.filter.next': 'Next',
  'trajectory.filter.clear': 'Clear filters',
  'trajectory.filter.empty': 'No matches in the current search scope.',
  'trajectory.filter.truncated': (v) =>
    `Some recorded text is excluded from search (${v?.count ?? 0} ${recordNoun(v?.count)}).`,
  'trajectory.filter.hidden': 'This record does not match the current filters.',
};
export const TRAJECTORY_FILTER_MESSAGES_JA: Record<string, FilterMessage> = {
  'trajectory.filter.search': '読み込み済みのレコードを検索…',
  'trajectory.filter.type': 'レコードの種類',
  'trajectory.filter.type.all': 'すべての種類',
  'trajectory.filter.type.request': 'リクエスト',
  'trajectory.filter.type.tool': 'ツール',
  'trajectory.filter.type.user': 'ユーザー入力',
  'trajectory.filter.type.message': 'メッセージ',
  'trajectory.filter.type.other': 'その他',
  'trajectory.filter.status': '実行ステータス',
  'trajectory.filter.status.all': 'すべてのステータス',
  'trajectory.filter.status.success': '成功',
  'trajectory.filter.status.error': '失敗',
  'trajectory.filter.status.cancelled': 'キャンセル済み',
  'trajectory.filter.status.running': '進行中',
  'trajectory.filter.status.unknown': '不明',
  'trajectory.filter.count': (v) => `${v?.count ?? 0} 件一致`,
  'trajectory.filter.position': (v) => `${v?.position ?? 0} / ${v?.count ?? 0}`,
  'trajectory.filter.button': 'フィルター',
  'trajectory.filter.active': (v) => `${v?.count ?? 0} アクティブ`,
  'trajectory.filter.clearSearch': '検索をクリア',
  'trajectory.filter.previous': '前へ',
  'trajectory.filter.next': '次へ',
  'trajectory.filter.clear': 'フィルターをクリア',
  'trajectory.filter.empty': '現在の検索範囲に一致するものはありません。',
  'trajectory.filter.truncated': (v) =>
    `一部の記録されたテキストは検索対象から除外されています (${v?.count ?? 0} 件)。`,
  'trajectory.filter.hidden':
    'このレコードは現在のフィルター条件に一致しません。',
};

export const TRAJECTORY_FILTER_MESSAGES_ZH: Record<string, FilterMessage> = {
  'trajectory.filter.search': '搜索已加载记录…',
  'trajectory.filter.type': '记录类型',
  'trajectory.filter.type.all': '全部类型',
  'trajectory.filter.type.request': '请求',
  'trajectory.filter.type.tool': '工具',
  'trajectory.filter.type.user': '用户输入',
  'trajectory.filter.type.message': '消息',
  'trajectory.filter.type.other': '其他',
  'trajectory.filter.status': '执行状态',
  'trajectory.filter.status.all': '全部状态',
  'trajectory.filter.status.success': '成功',
  'trajectory.filter.status.error': '失败',
  'trajectory.filter.status.cancelled': '取消',
  'trajectory.filter.status.running': '进行中',
  'trajectory.filter.status.unknown': '未知',
  'trajectory.filter.count': (v) => `匹配 ${v?.count ?? 0} 条`,
  'trajectory.filter.position': (v) => `${v?.position ?? 0} / ${v?.count ?? 0}`,
  'trajectory.filter.button': '筛选',
  'trajectory.filter.active': (v) => `${v?.count ?? 0} 项生效`,
  'trajectory.filter.clearSearch': '清除搜索',
  'trajectory.filter.previous': '上一条',
  'trajectory.filter.next': '下一条',
  'trajectory.filter.clear': '清除筛选',
  'trajectory.filter.empty': '当前搜索范围内无匹配。',
  'trajectory.filter.truncated': (v) =>
    `部分已记录正文未纳入搜索（${v?.count ?? 0} 条记录）。`,
  'trajectory.filter.hidden': '此记录不符合当前筛选。',
};

export const TRAJECTORY_FILTER_MESSAGES_RU: Record<string, FilterMessage> = {
  'trajectory.filter.search': 'Поиск по загруженным записям…',
  'trajectory.filter.type': 'Тип записи',
  'trajectory.filter.type.all': 'Все типы',
  'trajectory.filter.type.request': 'Запросы',
  'trajectory.filter.type.tool': 'Инструменты',
  'trajectory.filter.type.user': 'Ввод пользователя',
  'trajectory.filter.type.message': 'Сообщения',
  'trajectory.filter.type.other': 'Другое',
  'trajectory.filter.status': 'Статус выполнения',
  'trajectory.filter.status.all': 'Все статусы',
  'trajectory.filter.status.success': 'Успех',
  'trajectory.filter.status.error': 'Ошибка',
  'trajectory.filter.status.cancelled': 'Отменено',
  'trajectory.filter.status.running': 'В процессе',
  'trajectory.filter.status.unknown': 'Неизвестно',
  'trajectory.filter.count': (v) =>
    `${v?.count ?? 0} ${ruPlural(v?.count, 'совпадение', 'совпадения', 'совпадений')}`,
  'trajectory.filter.position': (v) =>
    `${v?.position ?? 0} из ${v?.count ?? 0}`,
  'trajectory.filter.button': 'Фильтр',
  'trajectory.filter.active': (v) => `${v?.count ?? 0} активных`,
  'trajectory.filter.clearSearch': 'Очистить поиск',
  'trajectory.filter.previous': 'Предыдущая',
  'trajectory.filter.next': 'Следующая',
  'trajectory.filter.clear': 'Сбросить фильтры',
  'trajectory.filter.empty': 'В текущей области поиска нет совпадений.',
  'trajectory.filter.truncated': (v) =>
    `Часть записанного текста исключена из поиска (${v?.count ?? 0} ${ruPlural(v?.count, 'запись', 'записи', 'записей')}).`,
  'trajectory.filter.hidden': 'Эта запись не соответствует текущим фильтрам.',
};

export const TRAJECTORY_FILTER_MESSAGES_AR: Record<string, FilterMessage> = {
  'trajectory.filter.search': 'البحث في السجلات المحمّلة…',
  'trajectory.filter.type': 'نوع السجل',
  'trajectory.filter.type.all': 'كل الأنواع',
  'trajectory.filter.type.request': 'الطلبات',
  'trajectory.filter.type.tool': 'الأدوات',
  'trajectory.filter.type.user': 'إدخال المستخدم',
  'trajectory.filter.type.message': 'الرسائل',
  'trajectory.filter.type.other': 'أخرى',
  'trajectory.filter.status': 'حالة التنفيذ',
  'trajectory.filter.status.all': 'كل الحالات',
  'trajectory.filter.status.success': 'نجح',
  'trajectory.filter.status.error': 'فشل',
  'trajectory.filter.status.cancelled': 'ملغى',
  'trajectory.filter.status.running': 'قيد التنفيذ',
  'trajectory.filter.status.unknown': 'غير معروف',
  'trajectory.filter.count': (v) => `${v?.count ?? 0} تطابق`,
  'trajectory.filter.position': (v) =>
    `${v?.position ?? 0} من ${v?.count ?? 0}`,
  'trajectory.filter.button': 'تصفية',
  'trajectory.filter.active': (v) => `${v?.count ?? 0} نشط`,
  'trajectory.filter.clearSearch': 'مسح البحث',
  'trajectory.filter.previous': 'السابق',
  'trajectory.filter.next': 'التالي',
  'trajectory.filter.clear': 'مسح الفلاتر',
  'trajectory.filter.empty': 'لا توجد تطابقات في نطاق البحث الحالي.',
  'trajectory.filter.truncated': (v) =>
    `بعض النصوص المسجلة مستبعدة من البحث (${v?.count ?? 0} سجل).`,
  'trajectory.filter.hidden': 'لا يطابق هذا السجل الفلاتر الحالية.',
};
