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
  'settings.option.serve.newSessionModel.last-used': '沿用上次使用',
  'settings.option.serve.newSessionModel.inherit': '繼承目前工作階段',
  'settings.label.serve.newSessionEffort': '新主工作階段推理強度',
  'settings.description.serve.newSessionEffort':
    '僅用於未明確指定推理強度的新 Web Shell 主工作階段；目標模型不支援的檔位會自動調整。',
  'settings.option.serve.newSessionEffort.default': '沿用模型預設',
  'settings.option.serve.newSessionEffort.last-used': '沿用上次使用',
  'settings.option.serve.newSessionEffort.inherit': '繼承目前工作階段',
  'settings.option.serve.newSessionEffort.lowest': '最低（可關閉則關閉）',
  'settings.option.serve.newSessionEffort.balanced': '均衡',
  'settings.option.serve.newSessionEffort.highest': '最高可用',
  'settings.option.serve.newSessionEffort.none': '關閉',
  'settings.option.serve.newSessionEffort.low': '低',
  'settings.option.serve.newSessionEffort.medium': '中',
  'settings.option.serve.newSessionEffort.high': '高',
  'settings.option.serve.newSessionEffort.xhigh': '極高',
  'settings.option.serve.newSessionEffort.max': '最高',
  'settings.label.serve.subSessionEffort': '子工作階段推理強度',
  'settings.description.serve.subSessionEffort':
    '設定委派子工作階段的預設推理強度；目標模型不支援的檔位會自動調整。',
  'settings.option.serve.subSessionEffort.default': '預設（本地自動繼承）',
  'settings.option.serve.subSessionEffort.model-default': '沿用目標模型預設',
  'settings.option.serve.subSessionEffort.inherit': '繼承父工作階段目前強度',
  'settings.option.serve.subSessionEffort.lowest': '最低（可關閉則關閉）',
  'settings.option.serve.subSessionEffort.balanced': '均衡',
  'settings.option.serve.subSessionEffort.highest': '最高可用',
  'settings.option.serve.subSessionEffort.none': '關閉',
  'settings.option.serve.subSessionEffort.low': '低',
  'settings.option.serve.subSessionEffort.medium': '中',
  'settings.option.serve.subSessionEffort.high': '高',
  'settings.option.serve.subSessionEffort.xhigh': '極高',
  'settings.option.serve.subSessionEffort.max': '最高',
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

export const NEW_SESSION_POLICY_MESSAGES_JA: Record<string, MessageEntry> = {
  'newSessionPolicy.hint.model.workspace': 'ワークスペースのデフォルト',
  'newSessionPolicy.hint.model.user': 'ユーザーのデフォルト',
  'newSessionPolicy.hint.model.lastUsed': '前回使用したモデル',
  'newSessionPolicy.hint.model.inherit': '現在のセッションを引き継ぐ',
  'newSessionPolicy.hint.model.unavailableFallback':
    '固定モデルは利用できません · デフォルトを使用',
  'newSessionPolicy.hint.effort.value': (v) =>
    `推論強度: ${v?.['effort'] ?? ''}`,
  'newSessionPolicy.hint.effort.workspace': (v) =>
    `ワークスペースの推論強度: ${v?.['effort'] ?? ''}`,
  'newSessionPolicy.hint.effort.user': (v) =>
    `ユーザーの推論強度: ${v?.['effort'] ?? ''}`,
  'newSessionPolicy.hint.effort.lastUsed': (v) =>
    `前回使用した推論強度: ${v?.['effort'] ?? ''}`,
  'newSessionPolicy.hint.effort.inherit': (v) =>
    `継承した推論強度: ${v?.['effort'] ?? ''}`,
  'newSessionPolicy.hint.effort.mode.lowest': '最低',
  'newSessionPolicy.hint.effort.mode.balanced': 'バランス',
  'newSessionPolicy.hint.effort.mode.highest': '最高',
};
