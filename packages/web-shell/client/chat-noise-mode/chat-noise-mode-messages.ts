/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

type MessageEntry =
  | string
  | ((vars?: Record<string, string | number>) => string);

export const CHAT_NOISE_MODE_MESSAGES_EN: Record<string, MessageEntry> = {
  'settings.label.ui.chatNoiseMode': 'Tool calls in chat',
  'settings.description.ui.chatNoiseMode':
    'Filter routine tool calls in the transcript. Approvals, questions, and errors are always shown.',
  'settings.option.ui.chatNoiseMode.showAll': 'Show all',
  'settings.option.ui.chatNoiseMode.hideSuccessful': 'Hide successful',
  'settings.option.ui.chatNoiseMode.hideAll': 'Hide all',
  'settings.option.ui.chatNoiseMode.zen': 'Zen',
};

export const CHAT_NOISE_MODE_MESSAGES_ZH: Record<string, MessageEntry> = {
  'settings.label.ui.chatNoiseMode': '对话工具展示',
  'settings.description.ui.chatNoiseMode':
    '过滤对话中的常规工具调用刷屏。审批、提问和错误始终显示。',
  'settings.option.ui.chatNoiseMode.showAll': '显示全部',
  'settings.option.ui.chatNoiseMode.hideSuccessful': '隐藏已成功',
  'settings.option.ui.chatNoiseMode.hideAll': '隐藏全部工具',
  'settings.option.ui.chatNoiseMode.zen': '禅模式',
};

export const CHAT_NOISE_MODE_MESSAGES_ZH_TW: Record<string, MessageEntry> = {
  'settings.label.ui.chatNoiseMode': '對話工具顯示',
  'settings.description.ui.chatNoiseMode':
    '過濾對話中的常規工具呼叫洗版。審批、提問與錯誤始終顯示。',
  'settings.option.ui.chatNoiseMode.showAll': '顯示全部',
  'settings.option.ui.chatNoiseMode.hideSuccessful': '隱藏已成功',
  'settings.option.ui.chatNoiseMode.hideAll': '隱藏全部工具',
  'settings.option.ui.chatNoiseMode.zen': '禪模式',
};

export const CHAT_NOISE_MODE_MESSAGES_RU: Record<string, MessageEntry> = {
  'settings.label.ui.chatNoiseMode': 'Вызовы инструментов в чате',
  'settings.description.ui.chatNoiseMode':
    'Скрывать обычные вызовы инструментов в чате. Подтверждения, вопросы и ошибки всегда отображаются.',
  'settings.option.ui.chatNoiseMode.showAll': 'Показать все',
  'settings.option.ui.chatNoiseMode.hideSuccessful': 'Скрыть успешные',
  'settings.option.ui.chatNoiseMode.hideAll': 'Скрыть все',
  'settings.option.ui.chatNoiseMode.zen': 'Дзен',
};

export const CHAT_NOISE_MODE_MESSAGES_AR: Record<string, MessageEntry> = {
  'settings.label.ui.chatNoiseMode': 'استدعاءات الأدوات في المحادثة',
  'settings.description.ui.chatNoiseMode':
    'تصفية استدعاءات الأدوات الروتينية في المحادثة. تبقى الموافقات والأسئلة والأخطاء ظاهرة دائمًا.',
  'settings.option.ui.chatNoiseMode.showAll': 'إظهار الكل',
  'settings.option.ui.chatNoiseMode.hideSuccessful': 'إخفاء الناجحة',
  'settings.option.ui.chatNoiseMode.hideAll': 'إخفاء الكل',
  'settings.option.ui.chatNoiseMode.zen': 'زن',
};

export const CHAT_NOISE_MODE_MESSAGES_JA: Record<string, MessageEntry> = {
  'settings.label.ui.chatNoiseMode': 'チャット内のツール呼び出し',
  'settings.description.ui.chatNoiseMode':
    '会話内の通常のツール呼び出しをフィルタします。承認、質問、エラーは常に表示されます。',
  'settings.option.ui.chatNoiseMode.showAll': 'すべて表示',
  'settings.option.ui.chatNoiseMode.hideSuccessful': '成功したものを非表示',
  'settings.option.ui.chatNoiseMode.hideAll': 'すべて非表示',
  'settings.option.ui.chatNoiseMode.zen': 'Zen',
};
