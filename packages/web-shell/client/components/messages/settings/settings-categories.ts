/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { DaemonSettingDescriptor } from '@qwen-code/web-shell/daemon-react-sdk';
import type { UseLiveVoiceSetupResult } from '../../../live/useLiveVoiceSetup';
import { THEME_SETTING_KEY } from '../../../themeContext';
import {
  DICTATION_SETTINGS,
  isItemVisible,
  isSettingVisible,
  type WebShellSettingsOptions,
} from '../../../settings';
import {
  isSettingHonoredInScope,
  isSettingVisibleInScope,
  matchesLocalSettingQuery,
  matchesSectionCardQuery,
  matchesSettingQuery,
  type ModelManagementSearchMatch,
} from '../settings-search';
import {
  formatSettingCategory,
  formatSettingDescription,
  formatSettingLabel,
  formatSettingOption,
  groupByCategory,
  HIDDEN_SETTING_KEYS,
  LIVE_SETTING_KEYS,
  LOCAL_SETTING_IDS,
  scopeHasValue,
  SESSION_DEFAULT_MODEL_KEYS,
  SUB_DIALOG_KEYS,
  type LocalSettingItem,
  type Scope,
  type SettingsPageCategory,
  type SettingsPageItem,
  type Translator,
} from './settings-formatting';

export interface SettingsCategoryView {
  activeRows: SettingsPageItem[];
  sessionDefaultRows: SettingsPageItem[];
  auxiliaryRows: SettingsPageItem[];
  splitModelSections: boolean;
  advancedRows: SettingsPageItem[];
  showModelManagement: boolean;
  modelPreferencesCwd: string | undefined;
  showArchivedSessions: boolean;
  showConnections: boolean;
  showWorkspaceDirectories: boolean;
  showDesktopConversations: boolean;
}

export function selectSettingsCategoryView(
  activeGroup: SettingsPageCategory | undefined,
  modelManagementSectionProps: unknown,
  modelPreferencesWorkspaceCwd: string | undefined,
): SettingsCategoryView {
  const activeRows =
    activeGroup?.items.filter(
      (item) =>
        item.type !== 'model-management' &&
        item.type !== 'connections' &&
        item.type !== 'archived-sessions' &&
        item.type !== 'workspace-directories' &&
        item.type !== 'desktop-conversations',
    ) ?? [];
  const showModelManagement =
    activeGroup?.items.some((item) => item.type === 'model-management') ??
    false;
  const sessionDefaultRows = showModelManagement
    ? activeRows.filter(
        (item) =>
          item.type === 'setting' &&
          SESSION_DEFAULT_MODEL_KEYS.has(item.setting.key),
      )
    : [];
  const auxiliaryRows = showModelManagement
    ? activeRows.filter(
        (item) =>
          item.type === 'setting' &&
          (SUB_DIALOG_KEYS.has(item.setting.key) ||
            DICTATION_SETTINGS.has(item.setting.key)) &&
          item.setting.key !== 'modelFallbacks',
      )
    : [];
  const splitModelSections =
    sessionDefaultRows.length > 0 || auxiliaryRows.length > 0;
  const advancedRows = splitModelSections
    ? activeRows.filter(
        (item) =>
          !sessionDefaultRows.includes(item) && !auxiliaryRows.includes(item),
      )
    : [];
  const modelPreferencesCwd =
    showModelManagement &&
    modelManagementSectionProps &&
    modelPreferencesWorkspaceCwd
      ? modelPreferencesWorkspaceCwd
      : undefined;
  return {
    activeRows,
    sessionDefaultRows,
    auxiliaryRows,
    splitModelSections,
    advancedRows,
    showModelManagement,
    modelPreferencesCwd,
    showArchivedSessions: activeGroup?.id === 'Archived',
    showConnections:
      activeGroup?.items.some((item) => item.type === 'connections') ?? false,
    showWorkspaceDirectories:
      activeGroup?.items.some(
        (item) => item.type === 'workspace-directories',
      ) ?? false,
    showDesktopConversations:
      activeGroup?.items.some(
        (item) => item.type === 'desktop-conversations',
      ) ?? false,
  };
}

export interface BuildSettingsPageCategoriesArgs {
  settings: DaemonSettingDescriptor[];
  forScope: Scope;
  t: Translator;
  liveSetup?: UseLiveVoiceSetupResult;
  hasArrowKeyHistory: boolean;
  hasNotifications: boolean;
  hasAppearance: boolean;
  hasModelManagement: boolean;
  hasConnections: boolean;
  hasArchivedSessions: boolean;
  hasWorkspaceDirectories: boolean;
  hasDesktopConversations: boolean;
  presentation?: WebShellSettingsOptions;
  showInitialLoading: boolean;
  workspaceSettingsWritable: boolean;
}

export function buildSettingsPageCategories({
  settings,
  forScope,
  t,
  liveSetup,
  hasArrowKeyHistory,
  hasNotifications,
  hasAppearance,
  hasModelManagement,
  hasConnections,
  hasArchivedSessions,
  hasWorkspaceDirectories,
  hasDesktopConversations,
  presentation,
  showInitialLoading,
  workspaceSettingsWritable,
}: BuildSettingsPageCategoriesArgs): SettingsPageCategory[] {
  const groupableSettings = settings.filter(
    (setting) =>
      !HIDDEN_SETTING_KEYS.has(setting.key) &&
      !LIVE_SETTING_KEYS.has(setting.key),
  );
  const groups: SettingsPageCategory[] = groupByCategory(groupableSettings).map(
    (group) => ({
      id: group.category,
      label: formatSettingCategory(group.category, t),
      items: group.items.map((setting) => ({
        type: 'setting' as const,
        setting,
      })),
    }),
  );
  const localItems: LocalSettingItem[] = [
    { type: 'local', localKey: 'careMode' },
    { type: 'local', localKey: 'chatWidth' },
    { type: 'local', localKey: 'chatNoiseMode' },
    { type: 'local', localKey: 'fontSize' },
  ];
  if (hasAppearance)
    localItems.unshift({ type: 'local', localKey: 'appearance' });
  if (hasArrowKeyHistory) {
    localItems.push({ type: 'local', localKey: 'arrowKeyHistory' });
  }
  const uiGroup =
    groups.find((group) => group.id === 'UI') ??
    groups.find((group) =>
      group.items.some(
        (item) =>
          item.type === 'setting' && item.setting.key === THEME_SETTING_KEY,
      ),
    );
  if (uiGroup) {
    const themeIndex = uiGroup.items.findIndex(
      (item) =>
        item.type === 'setting' && item.setting.key === THEME_SETTING_KEY,
    );
    uiGroup.items.splice(themeIndex + 1, 0, ...localItems);
  } else {
    groups.push({
      id: 'UI',
      label: formatSettingCategory('UI', t),
      items: localItems,
    });
  }
  if (hasNotifications) {
    (uiGroup?.items ?? localItems).push({
      type: 'local',
      localKey: 'browserNotifications',
    });
  }
  (uiGroup?.items ?? localItems).push({
    type: 'local',
    localKey: 'readAloud',
  });
  (uiGroup?.items ?? localItems).push({
    type: 'local',
    localKey: 'markdownSelectionActions',
  });
  if (liveSetup?.supported) {
    const experimental = groups.find((group) => group.id === 'Experimental');
    if (experimental) {
      experimental.items.unshift({ type: 'live' });
    } else {
      groups.push({
        id: 'Experimental',
        label: formatSettingCategory('Experimental', t),
        items: [{ type: 'live' }],
      });
    }
  }
  const daemon = groups.find((group) => group.id === 'Daemon');
  if (daemon) {
    daemon.items.unshift({ type: 'local-control' });
  } else {
    groups.push({
      id: 'Daemon',
      label: formatSettingCategory('Daemon', t),
      items: [{ type: 'local-control' }],
    });
  }
  if (hasModelManagement && !showInitialLoading) {
    const model = groups.find((group) => group.id === 'Model');
    if (model) model.items.push({ type: 'model-management' });
    else
      groups.push({
        id: 'Model',
        label: formatSettingCategory('Model', t),
        items: [{ type: 'model-management' }],
      });
  }
  if (hasConnections) {
    groups.push({
      id: 'Connections',
      label: formatSettingCategory('Connections', t),
      items: [{ type: 'connections' }],
    });
  }
  if (hasArchivedSessions) {
    groups.push({
      id: 'Archived',
      label: formatSettingCategory('Archived', t),
      items: [{ type: 'archived-sessions' }],
    });
  }
  // Extra directories are a workspace-scope concept; the User tab has no
  // equivalent list to show.
  if (hasWorkspaceDirectories && forScope === 'workspace') {
    groups.push({
      id: 'Workspace',
      label: t('workspaceDirectories.title'),
      items: [{ type: 'workspace-directories' }],
    });
  }
  // The desktop Conversations root is a shell-level choice, not a daemon
  // workspace/user setting, so it shows under both scope tabs.
  if (hasDesktopConversations) {
    groups.push({
      id: 'Desktop',
      label: formatSettingCategory('Desktop', t),
      items: [{ type: 'desktop-conversations' }],
    });
  }
  return (
    groups
      .map((group) => ({
        ...group,
        items: group.items.filter((item) => {
          if (item.type === 'setting') {
            return isSettingVisible(item.setting.key, presentation);
          }
          const id =
            item.type === 'local'
              ? LOCAL_SETTING_IDS[item.localKey]
              : item.type === 'live'
                ? 'builtin:live-setup'
                : item.type === 'local-control'
                  ? 'builtin:local-control'
                  : item.type === 'connections'
                    ? 'builtin:connections'
                    : item.type === 'archived-sessions'
                      ? 'builtin:archived-sessions'
                      : item.type === 'workspace-directories'
                        ? 'builtin:workspace-directories'
                        : item.type === 'desktop-conversations'
                          ? 'builtin:desktop-conversations'
                          : 'builtin:model-management';
          return isItemVisible(id, presentation);
        }),
      }))
      .filter((group) => group.items.length > 0)
      // Scope filtering runs after the category drop so a category whose rows
      // are all hidden in this scope still renders with a 0 badge instead of
      // disappearing from the nav. Badges, separators and the modified count
      // all read these items, so the filter has to happen here, not at render.
      .map((group) => ({
        ...group,
        items: group.items.filter(
          (item) =>
            item.type !== 'setting' ||
            isSettingVisibleInScope(
              item.setting,
              forScope,
              workspaceSettingsWritable ?? false,
            ),
        ),
      }))
  );
}

export interface FilterSettingsPageCategoriesArgs {
  categories: SettingsPageCategory[];
  isFiltering: boolean;
  scope: Scope;
  workspaceSettingsWritable: boolean;
  modifiedOnly: boolean;
  normalizedQuery: string;
  liveSetup?: UseLiveVoiceSetupResult;
  modelManagementFilterMatch?: ModelManagementSearchMatch | null;
  t: Translator;
  hasAppearance: boolean;
  localAppearance?: boolean;
}

export function filterSettingsPageCategories({
  categories,
  isFiltering,
  scope,
  workspaceSettingsWritable,
  modifiedOnly,
  normalizedQuery,
  liveSetup,
  modelManagementFilterMatch,
  t,
  hasAppearance,
  localAppearance = true,
}: FilterSettingsPageCategoriesArgs): SettingsPageCategory[] {
  if (!isFiltering) return [];
  const matched: SettingsPageCategory[] = [];
  for (const category of categories) {
    const items: SettingsPageItem[] = [];
    for (const item of category.items) {
      if (item.type === 'setting') {
        if (
          !isSettingVisibleInScope(
            item.setting,
            scope,
            workspaceSettingsWritable,
          )
        ) {
          continue;
        }
        if (
          modifiedOnly &&
          (!isSettingHonoredInScope(item.setting, scope) ||
            !scopeHasValue(item.setting, scope))
        ) {
          continue;
        }
        if (
          normalizedQuery &&
          !matchesSettingQuery(
            item.setting,
            normalizedQuery,
            t,
            (setting, t) => formatSettingLabel(setting, t, hasAppearance),
            (setting, t) => formatSettingDescription(setting, t, hasAppearance),
            formatSettingOption,
          )
        ) {
          continue;
        }
        items.push(item);
      } else if (
        item.type === 'local' &&
        !modifiedOnly &&
        normalizedQuery &&
        matchesLocalSettingQuery(
          item.localKey,
          normalizedQuery,
          t,
          localAppearance,
        )
      ) {
        items.push(item);
      } else if (
        ((item.type === 'live' && liveSetup) ||
          item.type === 'local-control') &&
        !modifiedOnly &&
        normalizedQuery &&
        matchesSectionCardQuery(item.type, normalizedQuery, t)
      ) {
        items.push(item);
      } else if (
        item.type === 'model-management' &&
        modelManagementFilterMatch !== undefined &&
        modelManagementFilterMatch !== null
      ) {
        items.push(item);
      }
    }
    if (items.length > 0) {
      matched.push({ id: category.id, label: category.label, items });
    }
  }
  return matched;
}

export function countModifiedSettings(
  categories: SettingsPageCategory[],
  scope: Scope,
  workspaceSettingsWritable: boolean,
): number {
  let count = 0;
  for (const category of categories) {
    for (const item of category.items) {
      if (
        item.type === 'setting' &&
        isSettingVisibleInScope(
          item.setting,
          scope,
          workspaceSettingsWritable,
        ) &&
        isSettingHonoredInScope(item.setting, scope) &&
        scopeHasValue(item.setting, scope)
      ) {
        count += 1;
      }
    }
  }
  return count;
}
