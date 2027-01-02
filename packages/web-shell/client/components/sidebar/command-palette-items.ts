/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { DaemonSettingDescriptor } from '@qwen-code/web-shell/daemon-react-sdk';
import type { CommandInfo } from '../../adapters/types';
import {
  languageLabel,
  WEB_SHELL_LANGUAGES,
  type WebShellLanguage,
} from '../../i18n';
import type { WebShellSettingsOptions } from '../../settings';
import type { SettingsScope } from '../../utils/navigationUrl';
import { getCommandDisplayCategory } from '../../utils/commandDisplay';
import { workspaceLabel } from '../../utils/workspace';
import {
  isSettingVisibleInScope,
  matchesLocalSettingQuery,
  matchesSectionCardQuery,
  matchesSettingQuery,
  type LocalSettingKey,
  type SectionCardKey,
} from '../messages/settings-search';
import { isUserOnlySetting } from '../messages/settings-scope-policy';
import { buildSettingsPageCategories } from '../messages/settings/settings-categories';
import {
  formatSettingDescription,
  formatSettingLabel,
  formatSettingOption,
} from '../messages/settings/settings-formatting';
import type { CommandPaletteStoreSnapshot } from './command-palette-frecency';
import {
  getPaletteFrecencyScore,
  isPalettePinned,
} from './command-palette-frecency';
import type { PaletteTranslator } from './command-palette-i18n';

export type CommandPaletteFilter = 'all' | 'sessions' | 'settings' | 'commands';

export interface CommandPaletteSettingTarget {
  category: string;
  targetId: string;
  scope?: SettingsScope;
}

export interface CommandPaletteWorkspaceOption {
  cwd: string;
  displayName?: string;
  primary?: boolean;
  trusted?: boolean;
}

export interface CommandPaletteContextProps {
  workspaceSettings?: readonly DaemonSettingDescriptor[];
  settingsAvailable?: boolean;
  projectFeaturesAvailable?: boolean;
  settingsPresentation?: WebShellSettingsOptions;
  workspaceSettingsWritable?: boolean;
  hasLiveSetup?: boolean;
  hasModelManagement?: boolean;
  commands?: readonly CommandInfo[];
  onOpenSettingTarget?: (target: CommandPaletteSettingTarget) => void;
  onRunCommand?: (command: CommandInfo, mode: 'insert' | 'execute') => void;
  onNewSession?: (workspaceCwd?: string) => Promise<boolean> | boolean;
  overloadPaused?: boolean;
  onSelectWorkspace?: (workspaceCwd: string | undefined) => void;
  selectedWorkspaceCwd?: string | null;
  onOpenSettings?: () => void;
  languageAction?: {
    label: string;
    change: (language: WebShellLanguage) => void;
  };
  onOpenSkills?: () => void;
  onOpenPlugins?: () => void;
  onOpenScheduledTasks?: () => void;
  onOpenEventInbox?: () => void;
  onOpenTokenUsage?: () => void;
  onOpenContextUsage?: () => void;
  onOpenSessions?: () => void;
  onOpenWorkspacesOverview?: () => void;
  onOpenPrWatches?: () => void;
  onOpenGoals?: () => void;
  onOpenWorkflows?: () => void;
  onOpenArtifacts?: () => void;
  onOpenDaemonStatus?: () => void;
  shortcutDisabled?: boolean;
}

export type CommandPaletteIconName =
  | 'new-session'
  | 'workspace'
  | 'settings'
  | 'skills'
  | 'plugins'
  | 'scheduled-tasks'
  | 'event-inbox'
  | 'usage'
  | 'sessions'
  | 'workspaces'
  | 'pr-watches'
  | 'goals'
  | 'workflows'
  | 'artifacts'
  | 'status'
  | 'command'
  | 'setting';

export interface PaletteSettingItem {
  kind: 'setting';
  id: string;
  title: string;
  description?: string;
  category: string;
  categoryLabel: string;
  settingKey?: string;
  localKey?: LocalSettingKey;
  sectionKey?: SectionCardKey;
  target: CommandPaletteSettingTarget;
  icon: 'setting';
  settingDescriptor?: DaemonSettingDescriptor;
}

export interface PaletteCommandItem {
  kind: 'command';
  id: string;
  title: string;
  description?: string;
  command: CommandInfo;
  commandCategory: 'custom' | 'skill' | 'system';
  autoExecute: boolean;
  argumentHint?: string;
  keywords: readonly string[];
  icon: 'command' | 'skills';
}

export interface PaletteActionItem {
  kind: 'action';
  id: string;
  title: string;
  description?: string;
  badge?: string;
  keywords: readonly string[];
  defaultPriority: number;
  disabled?: boolean;
  navigates?: boolean;
  icon: CommandPaletteIconName;
  run: () => void;
}

export type LocalPaletteItem =
  | PaletteSettingItem
  | PaletteCommandItem
  | PaletteActionItem;

type TranslateFn = (
  key: string,
  vars?: Record<string, string | number>,
) => string;

const ALL_TAB_PREVIEW_LIMIT = 6;
const EMPTY_FREQUENT_LIMIT = 5;
const EMPTY_QUICK_ACTIONS_LIMIT = 6;
const EMPTY_SETTINGS_TAB_LIMIT = 40;
const EMPTY_COMMANDS_TAB_LIMIT = 40;

export function canAutoExecuteCommand(command: CommandInfo): boolean {
  return (
    command.autoSubmit === true &&
    !command.argumentHint &&
    (!command.subcommands || command.subcommands.length === 0)
  );
}

function describeLocalSetting(
  localKey: LocalSettingKey,
  t: TranslateFn,
): { title: string; description?: string } {
  switch (localKey) {
    case 'appearance':
      return { title: t('appearance.title') };
    case 'careMode':
      return {
        title: t('careMode.title'),
        description: t('careMode.description'),
      };
    case 'chatWidth':
      return {
        title: t('settings.label.ui.chatWidth'),
        description: t('settings.description.ui.chatWidth'),
      };
    case 'fontSize':
      return {
        title: t('settings.label.ui.fontSize'),
        description: t('settings.description.ui.fontSize'),
      };
    case 'arrowKeyHistory':
      return {
        title: t('settings.arrowKeyHistory.label'),
        description: t('settings.arrowKeyHistory.description'),
      };
    case 'readAloud':
      return {
        title: t('readAloud.settings.title'),
        description: t('readAloud.settings.description'),
      };
    case 'browserNotifications':
      return {
        title: t('browserNotifications.label'),
        description: t('browserNotifications.description'),
      };
    case 'chatNoiseMode':
      return {
        title: t('settings.label.ui.chatNoiseMode'),
        description: t('settings.description.ui.chatNoiseMode'),
      };
    case 'markdownSelectionActions':
      return {
        title: t('settings.markdownSelectionActions.title'),
        description: t('settings.markdownSelectionActions.description'),
      };
  }
}

function describeSectionCard(
  cardKey: SectionCardKey,
  t: TranslateFn,
): { title: string; description?: string } {
  switch (cardKey) {
    case 'live':
      return {
        title: t('settings.liveSetup.title'),
        description: t('settings.liveSetup.description'),
      };
    case 'local-control':
      return {
        title: t('settings.localControl.title'),
        description: t('settings.localControl.description'),
      };
    case 'model-management':
      return {
        title: t('settings.models.title'),
        description: t('settings.models.providerConfiguration'),
      };
  }
}

export interface BuildSettingPaletteItemsArgs {
  settings: readonly DaemonSettingDescriptor[];
  settingsAvailable: boolean;
  presentation?: WebShellSettingsOptions;
  workspaceSettingsWritable: boolean;
  hasAppearance: boolean;
  hasArrowKeyHistory: boolean;
  hasNotifications: boolean;
  hasLiveSetup: boolean;
  hasModelManagement: boolean;
  t: TranslateFn;
}

export function buildSettingPaletteItems({
  settings,
  settingsAvailable,
  presentation,
  workspaceSettingsWritable,
  hasAppearance,
  hasArrowKeyHistory,
  hasNotifications,
  hasLiveSetup,
  hasModelManagement,
  t,
}: BuildSettingPaletteItemsArgs): PaletteSettingItem[] {
  if (!settingsAvailable) return [];
  const buildCategories = (
    forScope: Parameters<typeof buildSettingsPageCategories>[0]['forScope'],
  ) =>
    buildSettingsPageCategories({
      settings: [...settings],
      forScope,
      t,
      liveSetup: hasLiveSetup
        ? ({ supported: true } as Parameters<
            typeof buildSettingsPageCategories
          >[0]['liveSetup'])
        : undefined,
      hasArrowKeyHistory,
      hasNotifications,
      hasAppearance,
      hasModelManagement,
      hasConnections: false,
      hasArchivedSessions: false,
      hasWorkspaceDirectories: false,
      hasDesktopConversations: false,
      presentation,
      showInitialLoading: false,
      workspaceSettingsWritable,
    });
  const categories = buildCategories('user');
  const workspaceCategories = workspaceSettingsWritable
    ? buildCategories('workspace')
    : [];

  const items: PaletteSettingItem[] = [];
  const seenSettingIds = new Set<string>();
  const pushSetting = (
    category: (typeof categories)[number],
    setting: DaemonSettingDescriptor,
  ) => {
    const id = `setting:${setting.key}`;
    if (seenSettingIds.has(id)) return;
    const visibleInUser = isSettingVisibleInScope(
      setting,
      'user',
      workspaceSettingsWritable,
    );
    const visibleInWorkspace = isSettingVisibleInScope(
      setting,
      'workspace',
      workspaceSettingsWritable,
    );
    if (!visibleInUser && !visibleInWorkspace) return;
    seenSettingIds.add(id);
    const scope: SettingsScope | undefined =
      !workspaceSettingsWritable ||
      isUserOnlySetting(setting) ||
      !visibleInWorkspace
        ? 'user'
        : !visibleInUser
          ? 'workspace'
          : undefined;
    const title = formatSettingLabel(setting, t, hasAppearance);
    const description = formatSettingDescription(setting, t, hasAppearance);
    items.push({
      kind: 'setting',
      id,
      title,
      description: description || undefined,
      category: category.id,
      categoryLabel: category.label,
      settingKey: setting.key,
      target: {
        category: category.id,
        targetId: id,
        scope,
      },
      icon: 'setting',
      settingDescriptor: setting,
    });
  };

  for (const category of categories) {
    for (const entry of category.items) {
      if (entry.type === 'setting') {
        pushSetting(category, entry.setting);
      } else if (entry.type === 'local') {
        const { title, description } = describeLocalSetting(entry.localKey, t);
        items.push({
          kind: 'setting',
          id: `setting:local:${entry.localKey}`,
          title,
          description,
          category: category.id,
          categoryLabel: category.label,
          localKey: entry.localKey,
          target: {
            category: category.id,
            targetId: `local:${entry.localKey}`,
          },
          icon: 'setting',
        });
      } else if (
        entry.type === 'live' ||
        entry.type === 'local-control' ||
        entry.type === 'model-management'
      ) {
        const { title, description } = describeSectionCard(entry.type, t);
        items.push({
          kind: 'setting',
          id: `setting:card:${entry.type}`,
          title,
          description,
          category: category.id,
          categoryLabel: category.label,
          sectionKey: entry.type,
          target: {
            category: category.id,
            targetId: `card:${entry.type}`,
          },
          icon: 'setting',
        });
      }
    }
  }
  for (const category of workspaceCategories) {
    for (const entry of category.items) {
      if (entry.type === 'setting') {
        pushSetting(category, entry.setting);
      }
    }
  }
  return items;
}

export function buildActionAndCommandPaletteItems(
  context: CommandPaletteContextProps,
  workspaces: readonly CommandPaletteWorkspaceOption[],
  pt: PaletteTranslator,
): Array<PaletteActionItem | PaletteCommandItem> {
  const items: Array<PaletteActionItem | PaletteCommandItem> = [];

  if (context.onNewSession) {
    const onNew = context.onNewSession;
    items.push({
      kind: 'action',
      id: 'action:new-session',
      title: pt('palette.action.newSession'),
      description: pt('palette.action.newSessionDesc'),
      keywords: ['new', 'chat', 'session', 'task', '新建', '会话', '对话'],
      defaultPriority: 100,
      disabled: context.overloadPaused,
      icon: 'new-session',
      run: () => {
        void onNew();
      },
    });
  }

  if (context.onOpenSkills) {
    const open = context.onOpenSkills;
    items.push({
      kind: 'action',
      id: 'action:open-skills',
      title: pt('palette.action.openSkills'),
      description: pt('palette.action.openSkillsDesc'),
      keywords: ['skills', 'skill', '技能', 'plugins'],
      defaultPriority: 90,
      icon: 'skills',
      run: open,
    });
  }

  if (context.onOpenScheduledTasks) {
    const open = context.onOpenScheduledTasks;
    items.push({
      kind: 'action',
      id: 'action:open-scheduled-tasks',
      title: pt('palette.action.openScheduledTasks'),
      description: pt('palette.action.openScheduledTasksDesc'),
      keywords: ['cron', 'schedule', 'scheduled', 'tasks', '定时', '任务'],
      defaultPriority: 85,
      icon: 'scheduled-tasks',
      run: open,
    });
  }

  if (context.onOpenEventInbox) {
    const open = context.onOpenEventInbox;
    items.push({
      kind: 'action',
      id: 'action:open-event-inbox',
      title: pt('palette.action.openEventInbox'),
      description: pt('palette.action.openEventInboxDesc'),
      keywords: ['inbox', 'event', 'events', 'notifications', '事件', '收件箱'],
      defaultPriority: 84,
      icon: 'event-inbox',
      run: open,
    });
  }

  if (context.onOpenTokenUsage) {
    const open = context.onOpenTokenUsage;
    items.push({
      kind: 'action',
      id: 'action:open-token-usage',
      title: pt('palette.action.openTokenUsage'),
      description: pt('palette.action.openTokenUsageDesc'),
      keywords: ['usage', 'tokens', 'cost', 'stats', '用量', '统计'],
      defaultPriority: 82,
      navigates: false,
      icon: 'usage',
      run: open,
    });
  }

  if (context.onOpenContextUsage) {
    const open = context.onOpenContextUsage;
    items.push({
      kind: 'action',
      id: 'action:open-context-usage',
      title: pt('palette.action.openContextUsage'),
      description: pt('palette.action.openContextUsageDesc'),
      keywords: ['context', 'window', 'usage', 'compact', '上下文', '用量'],
      defaultPriority: 80,
      navigates: false,
      icon: 'usage',
      run: open,
    });
  }

  if (context.onOpenSettings && context.settingsAvailable !== false) {
    const open = context.onOpenSettings;
    items.push({
      kind: 'action',
      id: 'action:open-settings',
      title: pt('palette.action.openSettings'),
      description: pt('palette.action.openSettingsDesc'),
      keywords: ['settings', 'preferences', 'config', '设置', '偏好'],
      defaultPriority: 78,
      icon: 'settings',
      run: open,
    });
  }

  if (context.onOpenPlugins) {
    const open = context.onOpenPlugins;
    items.push({
      kind: 'action',
      id: 'action:open-plugins',
      title: pt('palette.action.openPlugins'),
      description: pt('palette.action.openPluginsDesc'),
      keywords: ['plugins', 'extensions', 'mcp', '插件', '扩展'],
      defaultPriority: 72,
      icon: 'plugins',
      run: open,
    });
  }

  if (context.onOpenSessions) {
    const open = context.onOpenSessions;
    items.push({
      kind: 'action',
      id: 'action:open-sessions-overview',
      title: pt('palette.action.openSessionsOverview'),
      description: pt('palette.action.openSessionsOverviewDesc'),
      keywords: ['sessions', 'overview', 'history', '会话', '总览'],
      defaultPriority: 70,
      icon: 'sessions',
      run: open,
    });
  }

  if (context.onOpenWorkspacesOverview) {
    const open = context.onOpenWorkspacesOverview;
    items.push({
      kind: 'action',
      id: 'action:open-workspaces-overview',
      title: pt('palette.action.openWorkspacesOverview'),
      description: pt('palette.action.openWorkspacesOverviewDesc'),
      keywords: ['workspaces', 'projects', 'folders', '工作区', '项目'],
      defaultPriority: 68,
      icon: 'workspaces',
      run: open,
    });
  }

  if (context.onOpenPrWatches) {
    const open = context.onOpenPrWatches;
    items.push({
      kind: 'action',
      id: 'action:open-pr-watches',
      title: pt('palette.action.openPrWatches'),
      description: pt('palette.action.openPrWatchesDesc'),
      keywords: ['pr', 'pull request', 'watches', 'autofix', 'github'],
      defaultPriority: 66,
      icon: 'pr-watches',
      run: open,
    });
  }

  if (context.onOpenGoals) {
    const open = context.onOpenGoals;
    items.push({
      kind: 'action',
      id: 'action:open-goals',
      title: pt('palette.action.openGoals'),
      description: pt('palette.action.openGoalsDesc'),
      keywords: ['goals', 'goal', '目标'],
      defaultPriority: 64,
      icon: 'goals',
      run: open,
    });
  }

  if (context.onOpenWorkflows) {
    const open = context.onOpenWorkflows;
    items.push({
      kind: 'action',
      id: 'action:open-workflows',
      title: pt('palette.action.openWorkflows'),
      description: pt('palette.action.openWorkflowsDesc'),
      keywords: ['workflows', 'workflow', '工作流'],
      defaultPriority: 62,
      icon: 'workflows',
      run: open,
    });
  }

  if (context.onOpenArtifacts) {
    const open = context.onOpenArtifacts;
    items.push({
      kind: 'action',
      id: 'action:open-artifacts',
      title: pt('palette.action.openArtifacts'),
      description: pt('palette.action.openArtifactsDesc'),
      keywords: ['artifacts', 'artifact', '产物', '文件'],
      defaultPriority: 60,
      icon: 'artifacts',
      run: open,
    });
  }

  if (context.onOpenDaemonStatus) {
    const open = context.onOpenDaemonStatus;
    items.push({
      kind: 'action',
      id: 'action:open-daemon-status',
      title: pt('palette.action.openDaemonStatus'),
      description: pt('palette.action.openDaemonStatusDesc'),
      keywords: ['daemon', 'status', 'health', 'metrics', '状态', '健康'],
      defaultPriority: 58,
      icon: 'status',
      run: open,
    });
  }

  const { languageAction } = context;
  if (languageAction) {
    for (const language of WEB_SHELL_LANGUAGES) {
      items.push({
        kind: 'action',
        id: `action:language:${language}`,
        title: `${languageAction.label}: ${languageLabel(language)}`,
        keywords: [
          'language',
          '语言',
          '語言',
          '言語',
          'язык',
          'اللغة',
          language,
        ],
        defaultPriority: 10,
        navigates: false,
        icon: 'settings',
        run: () => languageAction.change(language),
      });
    }
  }

  const switchableWorkspaces = workspaces.filter(
    (workspace) => workspace.trusted !== false,
  );
  if (context.onSelectWorkspace && switchableWorkspaces.length > 1) {
    const selectWorkspace = context.onSelectWorkspace;
    for (const ws of switchableWorkspaces) {
      const label = workspaceLabel(ws);
      const isCurrent =
        context.selectedWorkspaceCwd === null
          ? false
          : context.selectedWorkspaceCwd
            ? ws.cwd === context.selectedWorkspaceCwd
            : ws.primary === true;
      const targetCwd = ws.primary ? undefined : ws.cwd;
      items.push({
        kind: 'action',
        id: `action:switch-workspace:${ws.cwd}`,
        title: pt('palette.action.switchWorkspace', { name: label }),
        description: ws.cwd,
        badge: isCurrent
          ? pt('palette.action.currentWorkspace')
          : pt('palette.badge.workspace'),
        keywords: [
          'workspace',
          'switch',
          'project',
          '工作区',
          '切换',
          label,
          ws.cwd,
        ],
        defaultPriority: isCurrent ? 40 : 56,
        icon: 'workspace',
        run: () => selectWorkspace(targetCwd),
      });
    }
  }

  if (context.commands && context.onRunCommand) {
    const seen = new Set<string>();
    for (const command of context.commands) {
      const key = command.name.trim().toLowerCase();
      if (!key || seen.has(key)) continue;
      seen.add(key);
      const commandCategory = getCommandDisplayCategory(command);
      items.push({
        kind: 'command',
        id: `command:${key}`,
        title: `/${command.name}`,
        description: command.description || undefined,
        command,
        commandCategory,
        autoExecute: canAutoExecuteCommand(command),
        argumentHint: command.argumentHint,
        keywords: [
          command.name,
          `/${command.name}`,
          command.description,
          command.argumentHint ?? '',
          commandCategory,
        ].filter(Boolean),
        icon: commandCategory === 'skill' ? 'skills' : 'command',
      });
    }
  }

  return items;
}

function textMatchScore(
  normalizedQuery: string,
  primary: string,
  secondary: readonly (string | undefined)[],
): number {
  const cleanQuery = normalizedQuery.startsWith('/')
    ? normalizedQuery.slice(1)
    : normalizedQuery;
  const primaryLower = primary.toLowerCase();
  const primaryClean = primaryLower.startsWith('/')
    ? primaryLower.slice(1)
    : primaryLower;

  if (
    primaryLower === normalizedQuery ||
    (cleanQuery.length > 0 && primaryClean === cleanQuery)
  ) {
    return 120;
  }
  if (
    primaryLower.startsWith(normalizedQuery) ||
    (cleanQuery.length > 0 && primaryClean.startsWith(cleanQuery))
  ) {
    return 90;
  }
  if (
    primaryLower.includes(normalizedQuery) ||
    (cleanQuery.length > 0 && primaryClean.includes(cleanQuery))
  ) {
    return 65;
  }
  for (const field of secondary) {
    if (!field) continue;
    const fieldLower = field.toLowerCase();
    if (
      fieldLower.includes(normalizedQuery) ||
      (cleanQuery.length > 0 && fieldLower.includes(cleanQuery))
    ) {
      return 35;
    }
  }
  return 0;
}

function commandCategoryBonus(category: 'custom' | 'skill' | 'system'): number {
  if (category === 'custom') return 18;
  if (category === 'skill') return 10;
  return 0;
}

export function filterAndRankSettings(
  items: readonly PaletteSettingItem[],
  normalizedQuery: string,
  snapshot: CommandPaletteStoreSnapshot,
  t: TranslateFn,
  hasAppearance: boolean,
  now = Date.now(),
): PaletteSettingItem[] {
  const matched = normalizedQuery
    ? items.filter((item) => {
        if (item.settingDescriptor) {
          return matchesSettingQuery(
            item.settingDescriptor,
            normalizedQuery,
            t,
            (setting, translate) =>
              formatSettingLabel(setting, translate, hasAppearance),
            (setting, translate) =>
              formatSettingDescription(setting, translate, hasAppearance),
            formatSettingOption,
          );
        }
        if (item.localKey) {
          return matchesLocalSettingQuery(item.localKey, normalizedQuery, t);
        }
        if (item.sectionKey) {
          return matchesSectionCardQuery(item.sectionKey, normalizedQuery, t);
        }
        return false;
      })
    : [...items];

  return matched.sort((a, b) => {
    const pinDiff =
      Number(isPalettePinned(b.id, snapshot)) -
      Number(isPalettePinned(a.id, snapshot));
    if (pinDiff !== 0) return pinDiff;

    if (normalizedQuery) {
      const textDiff =
        textMatchScore(normalizedQuery, b.title, [
          b.settingKey,
          b.description,
          b.categoryLabel,
        ]) -
        textMatchScore(normalizedQuery, a.title, [
          a.settingKey,
          a.description,
          a.categoryLabel,
        ]);
      if (textDiff !== 0) return textDiff;
    }

    const freqDiff =
      getPaletteFrecencyScore(b.id, snapshot, now) -
      getPaletteFrecencyScore(a.id, snapshot, now);
    if (Math.abs(freqDiff) > 1e-6) return freqDiff;

    return 0;
  });
}

export function filterAndRankCommandsAndActions(
  items: readonly (PaletteActionItem | PaletteCommandItem)[],
  normalizedQuery: string,
  snapshot: CommandPaletteStoreSnapshot,
  now = Date.now(),
): Array<PaletteActionItem | PaletteCommandItem> {
  const scored: Array<{
    item: PaletteActionItem | PaletteCommandItem;
    score: number;
    pinned: boolean;
    frecency: number;
  }> = [];

  for (const item of items) {
    const pinned = isPalettePinned(item.id, snapshot);
    const frecency = getPaletteFrecencyScore(item.id, snapshot, now);
    if (normalizedQuery) {
      const match = textMatchScore(normalizedQuery, item.title, [
        item.description,
        ...item.keywords,
      ]);
      if (match <= 0) continue;
      const base =
        item.kind === 'command'
          ? commandCategoryBonus(item.commandCategory)
          : item.defaultPriority * 0.15;
      scored.push({
        item,
        pinned,
        frecency,
        score: match + base + Math.min(frecency * 8, 40) + (pinned ? 30 : 0),
      });
    } else {
      const base =
        item.kind === 'command'
          ? 50 + commandCategoryBonus(item.commandCategory)
          : item.defaultPriority;
      scored.push({
        item,
        pinned,
        frecency,
        score: base + frecency * 20 + (pinned ? 1000 : 0),
      });
    }
  }

  scored.sort((a, b) => {
    if (a.pinned !== b.pinned) return Number(b.pinned) - Number(a.pinned);
    if (Math.abs(b.score - a.score) > 1e-6) return b.score - a.score;
    return a.item.title.localeCompare(b.item.title);
  });

  return scored.map((entry) => entry.item);
}

export interface BuildEmptyPaletteGroupsResult {
  pinned: LocalPaletteItem[];
  frequent: LocalPaletteItem[];
  quickActions: Array<PaletteActionItem | PaletteCommandItem>;
  settingsPreview: PaletteSettingItem[];
  commandsPreview: Array<PaletteActionItem | PaletteCommandItem>;
}

export function buildEmptyPaletteGroups({
  filter,
  settings,
  commandsAndActions,
  snapshot,
  now = Date.now(),
}: {
  filter: CommandPaletteFilter;
  settings: readonly PaletteSettingItem[];
  commandsAndActions: readonly (PaletteActionItem | PaletteCommandItem)[];
  snapshot: CommandPaletteStoreSnapshot;
  now?: number;
}): BuildEmptyPaletteGroupsResult {
  const byId = new Map<string, LocalPaletteItem>();
  for (const item of commandsAndActions) byId.set(item.id, item);
  for (const item of settings) byId.set(item.id, item);

  const filterAllows = (item: LocalPaletteItem): boolean => {
    if (filter === 'all') return true;
    if (filter === 'settings') return item.kind === 'setting';
    if (filter === 'commands') {
      return item.kind === 'command' || item.kind === 'action';
    }
    return false;
  };

  const pinned: LocalPaletteItem[] = [];
  const usedIds = new Set<string>();
  for (const id of snapshot.pinnedIds) {
    const item = byId.get(id);
    if (!item || !filterAllows(item)) continue;
    pinned.push(item);
    usedIds.add(id);
  }

  const frequentCandidates: Array<{ item: LocalPaletteItem; score: number }> =
    [];
  for (const item of byId.values()) {
    if (usedIds.has(item.id) || !filterAllows(item)) continue;
    const score = getPaletteFrecencyScore(item.id, snapshot, now);
    if (score > 0.01) {
      frequentCandidates.push({ item, score });
    }
  }
  frequentCandidates.sort((a, b) => b.score - a.score);
  const frequent = frequentCandidates
    .slice(0, EMPTY_FREQUENT_LIMIT)
    .map((entry) => entry.item);
  for (const item of frequent) usedIds.add(item.id);

  if (filter === 'all') {
    const remainingSlots = Math.max(
      0,
      EMPTY_QUICK_ACTIONS_LIMIT - pinned.length - frequent.length,
    );
    const rankedActions = commandsAndActions.filter(
      (item) => !usedIds.has(item.id),
    );
    return {
      pinned,
      frequent,
      quickActions: rankedActions.slice(0, remainingSlots),
      settingsPreview: [],
      commandsPreview: [],
    };
  }

  if (filter === 'settings') {
    return {
      pinned,
      frequent,
      quickActions: [],
      settingsPreview: settings
        .filter((item) => !usedIds.has(item.id))
        .slice(0, EMPTY_SETTINGS_TAB_LIMIT),
      commandsPreview: [],
    };
  }

  if (filter === 'commands') {
    return {
      pinned,
      frequent,
      quickActions: [],
      settingsPreview: [],
      commandsPreview: commandsAndActions
        .filter((item) => !usedIds.has(item.id))
        .slice(0, EMPTY_COMMANDS_TAB_LIMIT),
    };
  }

  return {
    pinned: [],
    frequent: [],
    quickActions: [],
    settingsPreview: [],
    commandsPreview: [],
  };
}

export function sliceForAllTab<T>(items: readonly T[]): {
  visible: T[];
  totalCount: number;
  hasMore: boolean;
} {
  const totalCount = items.length;
  if (totalCount <= ALL_TAB_PREVIEW_LIMIT) {
    return { visible: [...items], totalCount, hasMore: false };
  }
  return {
    visible: items.slice(0, ALL_TAB_PREVIEW_LIMIT),
    totalCount,
    hasMore: true,
  };
}
