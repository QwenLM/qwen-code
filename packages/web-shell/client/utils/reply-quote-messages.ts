/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

type MessageVars = Record<string, string | number>;
type MessageEntry = string | ((vars?: MessageVars) => string);

export const REPLY_QUOTE_MESSAGES_EN: Record<string, MessageEntry> = {
  'replyQuote.action': 'Quote',
  'replyQuote.jumpToSource': (v) =>
    v?.preview ? `Jump to quoted reply: ${v.preview}` : 'Jump to quoted reply',
  'replyQuote.remove': 'Remove quote',
  'replyQuote.limitReached': (v) => `Up to ${v?.max ?? 10} quotes per message.`,
  'replyQuote.promptTooLong': (v) =>
    `Message with quotes is too long (${v?.current ?? ''}/${v?.max ?? ''} characters). Remove a quote or shorten your message.`,
  'replyQuote.sourceUnavailable':
    'Quoted message is not in the loaded transcript.',
};

export const REPLY_QUOTE_MESSAGES_ZH: Record<string, MessageEntry> = {
  'replyQuote.action': '引用',
  'replyQuote.jumpToSource': (v) =>
    v?.preview ? `跳转到引用原文：${v.preview}` : '跳转到引用原文',
  'replyQuote.remove': '移除引用',
  'replyQuote.limitReached': (v) => `单条消息最多引用 ${v?.max ?? 10} 段内容。`,
  'replyQuote.promptTooLong': (v) =>
    `包含引用的消息过长（${v?.current ?? ''}/${v?.max ?? ''} 字符），请删减引用或缩短正文。`,
  'replyQuote.sourceUnavailable': '引用的原消息不在当前已加载的对话中。',
};

export const REPLY_QUOTE_MESSAGES_ZH_TW: Record<string, MessageEntry> = {
  'replyQuote.action': '引用',
  'replyQuote.jumpToSource': (v) =>
    v?.preview ? `跳轉到引用原文：${v.preview}` : '跳轉到引用原文',
  'replyQuote.remove': '移除引用',
  'replyQuote.limitReached': (v) => `單則訊息最多引用 ${v?.max ?? 10} 段內容。`,
  'replyQuote.promptTooLong': (v) =>
    `包含引用的訊息過長（${v?.current ?? ''}/${v?.max ?? ''} 字元），請刪減引用或縮短正文。`,
  'replyQuote.sourceUnavailable': '引用的原訊息不在目前載入的對話中。',
};

export const REPLY_QUOTE_MESSAGES_RU: Record<string, MessageEntry> = {
  'replyQuote.action': 'Цитировать',
  'replyQuote.jumpToSource': (v) =>
    v?.preview
      ? `Перейти к цитируемому ответу: ${v.preview}`
      : 'Перейти к цитируемому ответу',
  'replyQuote.remove': 'Удалить цитату',
  'replyQuote.limitReached': (v) =>
    `До ${v?.max ?? 10} цитат в одном сообщении.`,
  'replyQuote.promptTooLong': (v) =>
    `Сообщение с цитатами слишком длинное (${v?.current ?? ''}/${v?.max ?? ''} символов). Удалите цитату или сократите текст.`,
  'replyQuote.sourceUnavailable':
    'Цитируемое сообщение отсутствует в загруженной истории.',
};

export const REPLY_QUOTE_MESSAGES_AR: Record<string, MessageEntry> = {
  'replyQuote.action': 'اقتباس',
  'replyQuote.jumpToSource': (v) =>
    v?.preview
      ? `الانتقال إلى الرد المقتبس: ${v.preview}`
      : 'الانتقال إلى الرد المقتبس',
  'replyQuote.remove': 'إزالة الاقتباس',
  'replyQuote.limitReached': (v) =>
    `يمكن إضافة ما يصل إلى ${v?.max ?? 10} اقتباسات لكل رسالة.`,
  'replyQuote.promptTooLong': (v) =>
    `الرسالة مع الاقتباسات طويلة جداً (${v?.current ?? ''}/${v?.max ?? ''} حرفاً). أزل اقتباساً أو اختصر رسالتك.`,
  'replyQuote.sourceUnavailable':
    'الرسالة المقتبسة غير موجودة في المحادثة المحملة.',
};

export const REPLY_QUOTE_MESSAGES_JA: Record<string, MessageEntry> = {
  'replyQuote.action': '引用',
  'replyQuote.jumpToSource': (v) =>
    v?.preview ? `引用元の返信へ移動: ${v.preview}` : '引用元の返信へ移動',
  'replyQuote.remove': '引用を削除',
  'replyQuote.limitReached': (v) =>
    `1 つのメッセージに最大 ${v?.max ?? 10} 件の引用を追加できます。`,
  'replyQuote.promptTooLong': (v) =>
    `引用付きのメッセージが長すぎます（${v?.current ?? ''}/${v?.max ?? ''} 文字）。引用を削除するか、メッセージを短くしてください。`,
  'replyQuote.sourceUnavailable':
    '引用元のメッセージは読み込まれている履歴にありません。',
};
