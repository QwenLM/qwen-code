/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

type MessageEntry =
  | string
  | ((vars?: Record<string, string | number>) => string);

/**
 * Interactive-only provenance hint strings for the Welcome composer's
 * new-session model and reasoning effort policies. Replaced with
 * `new-session-policy-messages.transcript-stub.ts` during `--mode transcript`
 * builds so `/export html` stays within its bundle budget.
 */
export const NEW_SESSION_POLICY_MESSAGES_EN: Record<string, MessageEntry> = {
  'newSessionPolicy.hint.model.workspace': 'Workspace default',
  'newSessionPolicy.hint.model.user': 'User default',
  'newSessionPolicy.hint.model.lastUsed': 'Last used model',
  'newSessionPolicy.hint.model.inherit': 'From active session',
  'newSessionPolicy.hint.model.unavailableFallback':
    'Pinned model unavailable · using default',
  'newSessionPolicy.hint.effort.value': (v) => `Effort: ${v?.['effort'] ?? ''}`,
  'newSessionPolicy.hint.effort.workspace': (v) =>
    `Workspace effort: ${v?.['effort'] ?? ''}`,
  'newSessionPolicy.hint.effort.user': (v) =>
    `User effort: ${v?.['effort'] ?? ''}`,
  'newSessionPolicy.hint.effort.lastUsed': (v) =>
    `Last used effort: ${v?.['effort'] ?? ''}`,
  'newSessionPolicy.hint.effort.inherit': (v) =>
    `Inherited effort: ${v?.['effort'] ?? ''}`,
  'newSessionPolicy.hint.effort.mode.lowest': 'Lowest',
  'newSessionPolicy.hint.effort.mode.balanced': 'Balanced',
  'newSessionPolicy.hint.effort.mode.highest': 'Highest',
};

export const NEW_SESSION_POLICY_MESSAGES_ZH: Record<string, MessageEntry> = {
  'newSessionPolicy.hint.model.workspace': '工作区默认',
  'newSessionPolicy.hint.model.user': '用户默认',
  'newSessionPolicy.hint.model.lastUsed': '上次使用模型',
  'newSessionPolicy.hint.model.inherit': '沿用当前会话',
  'newSessionPolicy.hint.model.unavailableFallback':
    '固定模型不可用 · 已回退默认',
  'newSessionPolicy.hint.effort.value': (v) =>
    `思考强度：${v?.['effort'] ?? ''}`,
  'newSessionPolicy.hint.effort.workspace': (v) =>
    `工作区思考强度：${v?.['effort'] ?? ''}`,
  'newSessionPolicy.hint.effort.user': (v) =>
    `用户思考强度：${v?.['effort'] ?? ''}`,
  'newSessionPolicy.hint.effort.lastUsed': (v) =>
    `上次使用思考强度：${v?.['effort'] ?? ''}`,
  'newSessionPolicy.hint.effort.inherit': (v) =>
    `沿用会话思考强度：${v?.['effort'] ?? ''}`,
  'newSessionPolicy.hint.effort.mode.lowest': '最低',
  'newSessionPolicy.hint.effort.mode.balanced': '均衡',
  'newSessionPolicy.hint.effort.mode.highest': '最高',
};

export const NEW_SESSION_POLICY_MESSAGES_ZH_TW: Record<string, MessageEntry> = {
  'newSessionPolicy.hint.model.workspace': '工作區預設',
  'newSessionPolicy.hint.model.user': '使用者預設',
  'newSessionPolicy.hint.model.lastUsed': '上次使用模型',
  'newSessionPolicy.hint.model.inherit': '沿用目前工作階段',
  'newSessionPolicy.hint.model.unavailableFallback':
    '固定模型無法使用 · 已退回預設',
  'newSessionPolicy.hint.effort.value': (v) =>
    `思考強度：${v?.['effort'] ?? ''}`,
  'newSessionPolicy.hint.effort.workspace': (v) =>
    `工作區思考強度：${v?.['effort'] ?? ''}`,
  'newSessionPolicy.hint.effort.user': (v) =>
    `使用者思考強度：${v?.['effort'] ?? ''}`,
  'newSessionPolicy.hint.effort.lastUsed': (v) =>
    `上次使用思考強度：${v?.['effort'] ?? ''}`,
  'newSessionPolicy.hint.effort.inherit': (v) =>
    `沿用工作階段思考強度：${v?.['effort'] ?? ''}`,
  'newSessionPolicy.hint.effort.mode.lowest': '最低',
  'newSessionPolicy.hint.effort.mode.balanced': '均衡',
  'newSessionPolicy.hint.effort.mode.highest': '最高',
};

export const NEW_SESSION_POLICY_MESSAGES_RU: Record<string, MessageEntry> = {
  'newSessionPolicy.hint.model.workspace': 'По умолчанию для рабочей области',
  'newSessionPolicy.hint.model.user': 'По умолчанию пользователя',
  'newSessionPolicy.hint.model.lastUsed': 'Последняя использованная модель',
  'newSessionPolicy.hint.model.inherit': 'Из активного сеанса',
  'newSessionPolicy.hint.model.unavailableFallback':
    'Закреплённая модель недоступна · используется по умолчанию',
  'newSessionPolicy.hint.effort.value': (v) => `Усилие: ${v?.['effort'] ?? ''}`,
  'newSessionPolicy.hint.effort.workspace': (v) =>
    `Усилие рабочей области: ${v?.['effort'] ?? ''}`,
  'newSessionPolicy.hint.effort.user': (v) =>
    `Усилие пользователя: ${v?.['effort'] ?? ''}`,
  'newSessionPolicy.hint.effort.lastUsed': (v) =>
    `Последнее усилие: ${v?.['effort'] ?? ''}`,
  'newSessionPolicy.hint.effort.inherit': (v) =>
    `Унаследованное усилие: ${v?.['effort'] ?? ''}`,
  'newSessionPolicy.hint.effort.mode.lowest': 'Минимальное',
  'newSessionPolicy.hint.effort.mode.balanced': 'Сбалансированное',
  'newSessionPolicy.hint.effort.mode.highest': 'Максимальное',
};

export const NEW_SESSION_POLICY_MESSAGES_AR: Record<string, MessageEntry> = {
  'newSessionPolicy.hint.model.workspace': 'افتراضي مساحة العمل',
  'newSessionPolicy.hint.model.user': 'افتراضي المستخدم',
  'newSessionPolicy.hint.model.lastUsed': 'آخر نموذج مستخدم',
  'newSessionPolicy.hint.model.inherit': 'من الجلسة النشطة',
  'newSessionPolicy.hint.model.unavailableFallback':
    'النموذج المثبّت غير متاح · استخدام الافتراضي',
  'newSessionPolicy.hint.effort.value': (v) => `الجهد: ${v?.['effort'] ?? ''}`,
  'newSessionPolicy.hint.effort.workspace': (v) =>
    `جهد مساحة العمل: ${v?.['effort'] ?? ''}`,
  'newSessionPolicy.hint.effort.user': (v) =>
    `جهد المستخدم: ${v?.['effort'] ?? ''}`,
  'newSessionPolicy.hint.effort.lastUsed': (v) =>
    `آخر جهد مستخدم: ${v?.['effort'] ?? ''}`,
  'newSessionPolicy.hint.effort.inherit': (v) =>
    `الجهد الموروث: ${v?.['effort'] ?? ''}`,
  'newSessionPolicy.hint.effort.mode.lowest': 'الأدنى',
  'newSessionPolicy.hint.effort.mode.balanced': 'متوازن',
  'newSessionPolicy.hint.effort.mode.highest': 'الأعلى',
};
