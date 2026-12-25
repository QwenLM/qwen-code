/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { WebShellLanguage } from '../../i18n-language';

export const selectionMessages = {
  en: {
    add: 'Add to chat',
    filtered: 'Add filtered rows to chat',
    preview: 'Preview',
    omitted: 'Some data omitted',
    blocked: 'Switch to a message draft to add table data.',
    keys: 'Use arrow keys to select cells. Hold Shift to extend the selection.',
  },
  'zh-CN': {
    add: '添加到对话',
    filtered: '将筛选结果添加到对话',
    preview: '预览',
    omitted: '部分数据已省略',
    blocked: '请先切换到普通消息草稿，再添加表格数据。',
    keys: '方向键选择单元格，按住 Shift 扩展选区。',
  },
  'zh-TW': {
    add: '加入對話',
    filtered: '將篩選結果加入對話',
    preview: '預覽',
    omitted: '已省略部分資料',
    blocked: '請先切換至一般訊息草稿，再加入表格資料。',
    keys: '方向鍵選取儲存格，按住 Shift 擴大選取範圍。',
  },
  ru: {
    add: 'Добавить в чат',
    filtered: 'Добавить отфильтрованные строки в чат',
    preview: 'Просмотр',
    omitted: 'Часть данных пропущена',
    blocked: 'Перейдите к обычному сообщению, чтобы добавить данные.',
    keys: 'Выбирайте ячейки стрелками. Удерживайте Shift для расширения выделения.',
  },
  ar: {
    add: 'إضافة إلى المحادثة',
    filtered: 'إضافة الصفوف المصفاة إلى المحادثة',
    preview: 'معاينة',
    omitted: 'تم حذف بعض البيانات',
    blocked: 'انتقل إلى مسودة رسالة عادية لإضافة بيانات الجدول.',
    keys: 'استخدم الأسهم لتحديد الخلايا واضغط باستمرار على Shift لتوسيع التحديد.',
  },
  ja: {
    add: 'チャットに追加',
    filtered: '絞り込み結果をチャットに追加',
    preview: 'プレビュー',
    omitted: '一部のデータを省略',
    blocked: '通常のメッセージに切り替えてから表データを追加してください。',
    keys: '矢印キーでセルを選択し、Shift キーを押しながら範囲を広げます。',
  },
} satisfies Record<WebShellLanguage, Record<string, string>>;
