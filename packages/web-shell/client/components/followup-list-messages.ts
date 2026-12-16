/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { WebShellLanguage } from '../i18n';

// Welcome's `welcome.exitShellForSuggestion` names task suggestions; this list
// edits a suggestion, so it keeps its own surface-specific shell copy.
const en = {
  fill: 'Edit in composer',
  send: 'Send now',
  dismiss: 'Dismiss all',
  full: 'Show full text',
  brief: 'Show previews',
  kept: 'Draft kept. Clear the text first or send the suggestion separately.',
  shell: 'Exit shell mode to edit a suggestion.',
};

export const followupListMessages: Record<WebShellLanguage, typeof en> = {
  en,
  'zh-CN': {
    fill: '填入输入框编辑',
    send: '立即发送',
    dismiss: '全部忽略',
    full: '显示全文',
    brief: '显示摘要',
    kept: '已保留草稿。请先清空文字，或单独发送建议。',
    shell: '请退出终端模式再编辑建议。',
  },
  'zh-TW': {
    fill: '填入輸入框編輯',
    send: '立即傳送',
    dismiss: '全部忽略',
    full: '顯示全文',
    brief: '顯示摘要',
    kept: '已保留草稿。請先清空文字，或單獨傳送建議。',
    shell: '請退出終端模式再編輯建議。',
  },
  ru: {
    fill: 'Изменить в поле ввода',
    send: 'Отправить сейчас',
    dismiss: 'Скрыть все',
    full: 'Полный текст',
    brief: 'Краткий вид',
    kept: 'Черновик сохранён. Очистите текст или отправьте подсказку отдельно.',
    shell: 'Выйдите из режима терминала, чтобы изменить подсказку.',
  },
  ar: {
    fill: 'تحرير في حقل الإدخال',
    send: 'إرسال الآن',
    dismiss: 'تجاهل الكل',
    full: 'عرض النص الكامل',
    brief: 'عرض المعاينات',
    kept: 'تم الاحتفاظ بالمسودة. امسح النص أولاً أو أرسل الاقتراح بشكل منفصل.',
    shell: 'اخرج من وضع الطرفية لتحرير الاقتراح.',
  },
};
