/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

type MessageEntry =
  | string
  | ((vars?: Record<string, string | number>) => string);

export const CHANNELS_HUB_MESSAGES_EN: Record<string, MessageEntry> = {
  'channels.workspace.noneAvailable':
    'No trusted workspace is available. Register or trust a workspace to view its Channel journal.',
  'channels.session.recent': 'Recent session',
  'channels.session.logs': 'Channel logs',
  'channels.tabs.sections': 'Channel sections',
  'channels.tabs.settings': 'Configuration',
  'channels.tabs.logs': 'Activity logs',
  'channels.pairingManager.action': 'Pairing',
  'channels.pairingManager.title': (v) => `Manage pairing for ${v?.['name']}`,
  'channels.action.viewLogs': 'Logs',
  'channels.action.viewLogsNamed': (v) =>
    `View activity logs for ${v?.['name'] ?? 'Channel'}`,
};
export const CHANNELS_HUB_MESSAGES_JA: Record<string, MessageEntry> = {
  'channels.workspace.noneAvailable':
    '信頼できるワークスペースがありません。チャンネルログを表示するには、ワークスペースを登録または信頼してください。',
  'channels.session.recent': '最近のセッション',
  'channels.session.logs': 'チャンネルログ',
  'channels.tabs.sections': 'チャンネルセクション',
  'channels.tabs.settings': '設定',
  'channels.tabs.logs': 'アクティビティログ',
  'channels.pairingManager.action': 'ペアリング',
  'channels.pairingManager.title': (v) => `${v?.['name']} のペアリング管理`,
  'channels.action.viewLogs': 'ログ',
  'channels.action.viewLogsNamed': (v) =>
    `アクティビティログを表示 ${v?.['name'] ?? 'チャンネル'}`,
};

export const CHANNELS_HUB_MESSAGES_ZH: Record<string, MessageEntry> = {
  'channels.workspace.noneAvailable':
    '没有可信工作区。请先登记或信任一个工作区，再查看其频道日志。',
  'channels.session.recent': '最近关联会话',
  'channels.session.logs': '频道日志',
  'channels.tabs.sections': '频道分区',
  'channels.tabs.settings': '配置',
  'channels.tabs.logs': '运行日志',
  'channels.pairingManager.action': '配对',
  'channels.pairingManager.title': (v) => `管理「${v?.['name']}」的配对`,
  'channels.action.viewLogs': '日志',
  'channels.action.viewLogsNamed': (v) =>
    `查看${v?.['name'] ?? '频道'}的运行日志`,
};

export const CHANNELS_HUB_MESSAGES_ZH_TW: Record<string, MessageEntry> = {
  'channels.workspace.noneAvailable':
    '沒有可信工作區。請先登記或信任一個工作區，再檢視其頻道日誌。',
  'channels.session.recent': '最近關聯工作階段',
  'channels.session.logs': '頻道日誌',
  'channels.tabs.sections': '頻道分區',
  'channels.tabs.settings': '設定',
  'channels.tabs.logs': '執行日誌',
  'channels.pairingManager.action': '配對',
  'channels.pairingManager.title': (v) => `管理「${v?.['name']}」的配對`,
  'channels.action.viewLogs': '日誌',
  'channels.action.viewLogsNamed': (v) =>
    `檢視${v?.['name'] ?? '頻道'}的執行日誌`,
};

export const CHANNELS_HUB_MESSAGES_RU: Record<string, MessageEntry> = {
  'channels.workspace.noneAvailable':
    'Нет доверенной рабочей области. Зарегистрируйте или доверьте рабочую область, чтобы открыть журнал канала.',
  'channels.session.recent': 'Недавний сеанс',
  'channels.session.logs': 'Журнал канала',
  'channels.tabs.sections': 'Разделы каналов',
  'channels.tabs.settings': 'Настройка',
  'channels.tabs.logs': 'Журнал работы',
  'channels.pairingManager.action': 'Сопряжение',
  'channels.pairingManager.title': (v) =>
    `Управление сопряжением: ${v?.['name']}`,
  'channels.action.viewLogs': 'Журнал',
  'channels.action.viewLogsNamed': (v) =>
    `Открыть журнал работы ${v?.['name'] ?? 'канала'}`,
};

export const CHANNELS_HUB_MESSAGES_AR: Record<string, MessageEntry> = {
  'channels.workspace.noneAvailable':
    'لا توجد مساحة عمل موثوقة متاحة. سجّل مساحة عمل أو وثّقها لعرض سجل القناة.',
  'channels.session.recent': 'جلسة حديثة',
  'channels.session.logs': 'سجلات القناة',
  'channels.tabs.sections': 'أقسام القنوات',
  'channels.tabs.settings': 'الإعدادات',
  'channels.tabs.logs': 'سجل النشاط',
  'channels.pairingManager.action': 'الاقتران',
  'channels.pairingManager.title': (v) => `إدارة الاقتران لـ ${v?.['name']}`,
  'channels.action.viewLogs': 'السجل',
  'channels.action.viewLogsNamed': (v) =>
    `عرض سجل نشاط ${v?.['name'] ?? 'القناة'}`,
};
