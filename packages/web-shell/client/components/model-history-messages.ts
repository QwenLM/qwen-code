/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

type MessageEntry =
  | string
  | ((vars?: Record<string, string | number>) => string);

export const MODEL_HISTORY_MESSAGES_EN: Record<string, MessageEntry> = {
  'model.history': 'Model history',
  'model.back': 'Switch back',
  'model.backHint': 'Switch back in this session only',
  'model.historyUnavailable': 'Unavailable',
  'model.unknown': 'unknown',
};

export const MODEL_HISTORY_MESSAGES_ZH: Record<string, MessageEntry> = {
  'model.history': '模型切换历史',
  'model.back': '切回',
  'model.backHint': '仅在此会话切回上一个模型',
  'model.historyUnavailable': '不可用',
  'model.unknown': '未知',
};

export const MODEL_HISTORY_MESSAGES_ZH_TW: Record<string, MessageEntry> = {
  'model.history': '模型切換歷史',
  'model.back': '切回',
  'model.backHint': '僅在此工作階段切回上一個模型',
  'model.historyUnavailable': '無法使用',
  'model.unknown': '未知',
};

export const MODEL_HISTORY_MESSAGES_RU: Record<string, MessageEntry> = {
  'model.history': 'История смены моделей',
  'model.back': 'Вернуть',
  'model.backHint': 'Вернуть предыдущую модель только в этом сеансе',
  'model.historyUnavailable': 'Недоступно',
  'model.unknown': 'неизвестно',
};

export const MODEL_HISTORY_MESSAGES_AR: Record<string, MessageEntry> = {
  'model.history': 'سجل تبديل النماذج',
  'model.back': 'العودة',
  'model.backHint': 'العودة إلى النموذج السابق في هذه الجلسة فقط',
  'model.historyUnavailable': 'غير متاح',
  'model.unknown': 'غير معروف',
};
