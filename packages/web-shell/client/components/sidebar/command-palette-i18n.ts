/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback } from 'react';
import { useI18n, type WebShellLanguage } from '../../i18n';

type PaletteMessage =
  | string
  | ((vars?: Record<string, string | number>) => string);

export type CommandPaletteMessageKey = keyof typeof EN_MESSAGES;

const EN_MESSAGES = {
  'palette.ariaLabel': 'Command palette',
  'palette.placeholder': 'Search sessions, settings, commands…',
  'palette.filter.ariaLabel': 'Filter results by category',
  'palette.filter.all': 'All',
  'palette.filter.sessions': 'Sessions',
  'palette.filter.settings': 'Settings',
  'palette.filter.commands': 'Commands',
  'palette.section.pinned': 'Pinned',
  'palette.section.frequent': 'Frequent',
  'palette.section.quickActions': 'Quick actions',
  'palette.section.commands': 'Commands & actions',
  'palette.section.settings': 'Settings',
  'palette.section.viewAll': (vars?: Record<string, string | number>) =>
    `View all ${vars?.['count'] ?? ''}`,
  'palette.pin': (vars?: Record<string, string | number>) =>
    `Pin ${vars?.['label'] ?? ''}`.trim(),
  'palette.unpin': (vars?: Record<string, string | number>) =>
    `Unpin ${vars?.['label'] ?? ''}`.trim(),
  'palette.pinTitle': 'Pin to top',
  'palette.unpinTitle': 'Unpin',
  'palette.badge.custom': 'Custom',
  'palette.badge.skill': 'Skill',
  'palette.badge.command': 'Command',
  'palette.badge.workspace': 'Workspace',
  'palette.badge.run': 'Run',
  'palette.badge.insert': 'Insert',
  'palette.empty.all': 'No matching sessions, settings, or commands',
  'palette.empty.allHint': 'Try a different keyword or switch filters.',
  'palette.empty.settings': 'No matching settings',
  'palette.empty.settingsHint': 'Try a setting name, category, or key.',
  'palette.empty.commands': 'No matching commands or actions',
  'palette.empty.commandsHint': 'Try a slash command or workspace action.',
  'palette.empty.settingsIdle': 'No settings available right now.',
  'palette.empty.commandsIdle': 'No commands or actions available right now.',
  'palette.action.newSession': 'New session',
  'palette.action.newSessionDesc': 'Start a fresh conversation',
  'palette.action.switchWorkspace': (vars?: Record<string, string | number>) =>
    `Switch workspace: ${vars?.['name'] ?? ''}`,
  'palette.action.currentWorkspace': 'Current workspace',
  'palette.action.openSettings': 'Open settings',
  'palette.action.openSettingsDesc': 'Configure preferences and workspace',
  'palette.action.openSkills': 'Open Skills',
  'palette.action.openSkillsDesc': 'Browse and manage workspace skills',
  'palette.action.openPlugins': 'Open Extensions & Plugins',
  'palette.action.openPluginsDesc': 'Manage MCP, skills, and extensions',
  'palette.action.openScheduledTasks': 'Open Scheduled Tasks',
  'palette.action.openScheduledTasksDesc': 'View and manage recurring tasks',
  'palette.action.openEventInbox': 'Open Event Inbox',
  'palette.action.openEventInboxDesc': 'Inspect attention items and events',
  'palette.action.openTokenUsage': 'Open Token Usage',
  'palette.action.openTokenUsageDesc': 'Inspect session token statistics',
  'palette.action.openContextUsage': 'Open Context Usage',
  'palette.action.openContextUsageDesc':
    'Inspect context window breakdown for this session',
  'palette.action.openSessionsOverview': 'Open Sessions Overview',
  'palette.action.openSessionsOverviewDesc':
    'Browse all sessions across workspaces',
  'palette.action.openWorkspacesOverview': 'Open Workspaces',
  'palette.action.openWorkspacesOverviewDesc':
    'View and manage registered workspaces',
  'palette.action.openPrWatches': 'Open PR Watches',
  'palette.action.openPrWatchesDesc': 'Monitor watched pull requests',
  'palette.action.openGoals': 'Open Goals',
  'palette.action.openGoalsDesc': 'View and manage active goals',
  'palette.action.openWorkflows': 'Open Workflows',
  'palette.action.openWorkflowsDesc': 'Run and inspect dynamic workflows',
  'palette.action.openArtifacts': 'Open Artifacts',
  'palette.action.openArtifactsDesc': 'Browse workspace artifacts',
  'palette.action.openDaemonStatus': 'Open Daemon Status',
  'palette.action.openDaemonStatusDesc': 'Check daemon health and metrics',
  'palette.hint.run': 'Run',
} as const satisfies Record<string, PaletteMessage>;

const ZH_CN_MESSAGES: Record<CommandPaletteMessageKey, PaletteMessage> = {
  'palette.ariaLabel': '快捷命令面板',
  'palette.placeholder': '搜索会话、设置或命令…',
  'palette.filter.ariaLabel': '按分类筛选结果',
  'palette.filter.all': '全部',
  'palette.filter.sessions': '会话',
  'palette.filter.settings': '设置',
  'palette.filter.commands': '命令',
  'palette.section.pinned': '已置顶',
  'palette.section.frequent': '常用',
  'palette.section.quickActions': '快捷动作',
  'palette.section.commands': '命令与动作',
  'palette.section.settings': '设置项',
  'palette.section.viewAll': (vars) => `查看全部 ${vars?.['count'] ?? ''} 项`,
  'palette.pin': (vars) => `置顶 ${vars?.['label'] ?? ''}`.trim(),
  'palette.unpin': (vars) => `取消置顶 ${vars?.['label'] ?? ''}`.trim(),
  'palette.pinTitle': '置顶到顶部',
  'palette.unpinTitle': '取消置顶',
  'palette.badge.custom': '自定义',
  'palette.badge.skill': 'Skill',
  'palette.badge.command': '命令',
  'palette.badge.workspace': '工作区',
  'palette.badge.run': '执行',
  'palette.badge.insert': '填入',
  'palette.empty.all': '未找到匹配的会话、设置或命令',
  'palette.empty.allHint': '尝试更换关键词或切换分类筛选。',
  'palette.empty.settings': '未找到匹配的设置项',
  'palette.empty.settingsHint': '尝试输入设置名称、分类或键名。',
  'palette.empty.commands': '未找到匹配的命令或动作',
  'palette.empty.commandsHint': '尝试输入斜杠命令或工作区动作名称。',
  'palette.empty.settingsIdle': '当前没有可用的设置项。',
  'palette.empty.commandsIdle': '当前没有可用的命令或快捷动作。',
  'palette.action.newSession': '新建会话',
  'palette.action.newSessionDesc': '开启一段新的对话',
  'palette.action.switchWorkspace': (vars) =>
    `切换工作区：${vars?.['name'] ?? ''}`,
  'palette.action.currentWorkspace': '当前工作区',
  'palette.action.openSettings': '打开设置',
  'palette.action.openSettingsDesc': '配置偏好与工作区选项',
  'palette.action.openSkills': '打开 Skills',
  'palette.action.openSkillsDesc': '浏览与管理工作区技能',
  'palette.action.openPlugins': '打开扩展与插件',
  'palette.action.openPluginsDesc': '管理 MCP、Skills 与扩展',
  'palette.action.openScheduledTasks': '打开定时任务',
  'palette.action.openScheduledTasksDesc': '查看与管理定时执行任务',
  'palette.action.openEventInbox': '打开 Event Inbox',
  'palette.action.openEventInboxDesc': '查看待处理提醒与事件流',
  'palette.action.openTokenUsage': '打开 Token 用量',
  'palette.action.openTokenUsageDesc': '查看当前会话 Token 统计',
  'palette.action.openContextUsage': '打开上下文用量',
  'palette.action.openContextUsageDesc': '查看当前会话上下文窗口明细',
  'palette.action.openSessionsOverview': '打开会话总览',
  'palette.action.openSessionsOverviewDesc': '跨工作区浏览全部会话',
  'palette.action.openWorkspacesOverview': '打开工作区管理',
  'palette.action.openWorkspacesOverviewDesc': '查看与管理已登记工作区',
  'palette.action.openPrWatches': '打开 PR Watches',
  'palette.action.openPrWatchesDesc': '监控已关注的 Pull Request',
  'palette.action.openGoals': '打开 Goals',
  'palette.action.openGoalsDesc': '查看与管理进行中的目标',
  'palette.action.openWorkflows': '打开 Workflows',
  'palette.action.openWorkflowsDesc': '运行与查看动态工作流',
  'palette.action.openArtifacts': '打开 Artifacts',
  'palette.action.openArtifactsDesc': '浏览工作区产物库',
  'palette.action.openDaemonStatus': '打开 Daemon 状态',
  'palette.action.openDaemonStatusDesc': '检查守护进程健康度与指标',
  'palette.hint.run': '执行',
};

const ZH_TW_MESSAGES: Record<CommandPaletteMessageKey, PaletteMessage> = {
  'palette.ariaLabel': '快捷命令面板',
  'palette.placeholder': '搜尋會話、設定或命令…',
  'palette.filter.ariaLabel': '按分類篩選結果',
  'palette.filter.all': '全部',
  'palette.filter.sessions': '會話',
  'palette.filter.settings': '設定',
  'palette.filter.commands': '命令',
  'palette.section.pinned': '已置頂',
  'palette.section.frequent': '常用',
  'palette.section.quickActions': '快捷動作',
  'palette.section.commands': '命令與動作',
  'palette.section.settings': '設定項',
  'palette.section.viewAll': (vars) => `查看全部 ${vars?.['count'] ?? ''} 項`,
  'palette.pin': (vars) => `置頂 ${vars?.['label'] ?? ''}`.trim(),
  'palette.unpin': (vars) => `取消置頂 ${vars?.['label'] ?? ''}`.trim(),
  'palette.pinTitle': '置頂到頂部',
  'palette.unpinTitle': '取消置頂',
  'palette.badge.custom': '自訂',
  'palette.badge.skill': 'Skill',
  'palette.badge.command': '命令',
  'palette.badge.workspace': '工作區',
  'palette.badge.run': '執行',
  'palette.badge.insert': '填入',
  'palette.empty.all': '找不到匹配的會話、設定或命令',
  'palette.empty.allHint': '嘗試更換關鍵詞或切換分類篩選。',
  'palette.empty.settings': '找不到匹配的設定項',
  'palette.empty.settingsHint': '嘗試輸入設定名稱、分類或鍵名。',
  'palette.empty.commands': '找不到匹配的命令或動作',
  'palette.empty.commandsHint': '嘗試輸入斜線命令或工作區動作名稱。',
  'palette.empty.settingsIdle': '目前沒有可用的設定項。',
  'palette.empty.commandsIdle': '目前沒有可用的命令或快捷動作。',
  'palette.action.newSession': '新建會話',
  'palette.action.newSessionDesc': '開啟一段新的對話',
  'palette.action.switchWorkspace': (vars) =>
    `切換工作區：${vars?.['name'] ?? ''}`,
  'palette.action.currentWorkspace': '目前工作區',
  'palette.action.openSettings': '開啟設定',
  'palette.action.openSettingsDesc': '設定偏好與工作區選項',
  'palette.action.openSkills': '開啟 Skills',
  'palette.action.openSkillsDesc': '瀏覽與管理工作區技能',
  'palette.action.openPlugins': '開啟擴充與外掛',
  'palette.action.openPluginsDesc': '管理 MCP、Skills 與擴充',
  'palette.action.openScheduledTasks': '開啟排程任務',
  'palette.action.openScheduledTasksDesc': '查看與管理排程執行任務',
  'palette.action.openEventInbox': '開啟 Event Inbox',
  'palette.action.openEventInboxDesc': '查看待處理提醒與事件流',
  'palette.action.openTokenUsage': '開啟 Token 用量',
  'palette.action.openTokenUsageDesc': '查看目前會話 Token 統計',
  'palette.action.openContextUsage': '開啟上下文用量',
  'palette.action.openContextUsageDesc': '查看目前會話上下文視窗明細',
  'palette.action.openSessionsOverview': '開啟會話總覽',
  'palette.action.openSessionsOverviewDesc': '跨工作區瀏覽全部會話',
  'palette.action.openWorkspacesOverview': '開啟工作區管理',
  'palette.action.openWorkspacesOverviewDesc': '查看與管理已登記工作區',
  'palette.action.openPrWatches': '開啟 PR Watches',
  'palette.action.openPrWatchesDesc': '監控已關注的 Pull Request',
  'palette.action.openGoals': '開啟 Goals',
  'palette.action.openGoalsDesc': '查看與管理進行中的目標',
  'palette.action.openWorkflows': '開啟 Workflows',
  'palette.action.openWorkflowsDesc': '執行與查看動態工作流',
  'palette.action.openArtifacts': '開啟 Artifacts',
  'palette.action.openArtifactsDesc': '瀏覽工作區產物庫',
  'palette.action.openDaemonStatus': '開啟 Daemon 狀態',
  'palette.action.openDaemonStatusDesc': '檢查守護程序健康度與指標',
  'palette.hint.run': '執行',
};

// Staged locale rollout: the unified palette ships en / zh-CN / zh-TW copy
// first; other WEB_SHELL_LANGUAGES (ru/ar/ja) deliberately fall back to
// EN_MESSAGES until their palette translations land.
const PALETTE_MESSAGES: Partial<
  Record<WebShellLanguage, Record<CommandPaletteMessageKey, PaletteMessage>>
> = {
  en: EN_MESSAGES,
  'zh-CN': ZH_CN_MESSAGES,
  'zh-TW': ZH_TW_MESSAGES,
};

export type PaletteTranslator = (
  key: CommandPaletteMessageKey,
  vars?: Record<string, string | number>,
) => string;

export function createPaletteTranslator(
  language: WebShellLanguage,
): PaletteTranslator {
  const table = PALETTE_MESSAGES[language] ?? EN_MESSAGES;
  return (key, vars) => {
    const entry = table[key] ?? EN_MESSAGES[key];
    return typeof entry === 'function' ? entry(vars) : entry;
  };
}

export function useCommandPaletteI18n(): PaletteTranslator {
  const { language } = useI18n();
  return useCallback(
    (key: CommandPaletteMessageKey, vars?: Record<string, string | number>) =>
      createPaletteTranslator(language)(key, vars),
    [language],
  );
}
