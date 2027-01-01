/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback, useMemo, type MutableRefObject } from 'react';
import type { DaemonSettingDescriptor } from '@qwen-code/web-shell/daemon-react-sdk';
import type { CommandInfo } from '../../adapters/types';
import type { EditorHandle } from '../../hooks/useComposerCore';
import type { WebShellSettingsOptions } from '../../settings';
import type {
  CommandPaletteContextProps,
  CommandPaletteSettingTarget,
} from './command-palette-items';
import { useNavigateToPlugins } from '../../app-guarded-navigation';
import { useCommandPaletteShortcut } from './use-command-palette-shortcut';

export interface RunPaletteCommandDeps {
  editorRef: MutableRefObject<EditorHandle | null>;
  guardLeave: (action: () => void) => void;
  closePanel: () => void;
  showChat: () => void;
  closeMobileDrawer: () => void;
  expandMobileComposerIfCollapsed: () => void;
}

export function runPaletteSlashCommand(
  command: CommandInfo,
  mode: 'insert' | 'execute',
  deps: RunPaletteCommandDeps,
): void {
  deps.guardLeave(() => {
    deps.closePanel();
    deps.showChat();
    deps.closeMobileDrawer();
    deps.expandMobileComposerIfCollapsed();
    window.setTimeout(() => {
      const editor = deps.editorRef.current;
      if (!editor) return;
      if (mode === 'execute') {
        editor.submit({
          text: `/${command.name}`,
          forceSlash: true,
          preserveDraft: true,
        });
      } else {
        editor.setText(`/${command.name} `, {
          prepend: true,
          exitShellMode: true,
        });
      }
      editor.focus();
    }, 0);
  });
}

export interface UseAppCommandPaletteArgs extends RunPaletteCommandDeps {
  languageAction?: CommandPaletteContextProps['languageAction'];
  workspaceSettings: readonly DaemonSettingDescriptor[];
  settingsAvailable: boolean;
  settingsPresentation: WebShellSettingsOptions | undefined;
  workspaceSettingsWritable: boolean;
  hasLiveSetup: boolean;
  hasModelManagement: boolean;
  commands: readonly CommandInfo[];
  onOpenSettingTarget: (target: CommandPaletteSettingTarget) => void;
  projectFeaturesAvailable: boolean;
  setPluginInitialTab: (tab: 'extensions' | 'mcp' | 'skills') => void;
  setPluginWorkspaceCwd: (workspaceCwd: string | undefined) => void;
  setPluginNavigationRequest: (
    update: (previous: number | undefined) => number,
  ) => void;
  openPanel: (panel: 'plugins') => void;
  onOpenTokenUsage: (() => void) | undefined;
  onOpenContextUsage: (() => void) | undefined;
  onSelectWorkspace?: (workspaceCwd: string | undefined) => void;
  selectedWorkspaceCwd?: string | null;
  shortcutDisabled: boolean;
}

export function useAppCommandPalette({
  languageAction,
  workspaceSettings,
  settingsAvailable,
  settingsPresentation,
  workspaceSettingsWritable,
  hasLiveSetup,
  hasModelManagement,
  commands,
  onOpenSettingTarget,
  projectFeaturesAvailable,
  setPluginInitialTab,
  setPluginWorkspaceCwd,
  setPluginNavigationRequest,
  openPanel,
  onOpenTokenUsage,
  onOpenContextUsage,
  onSelectWorkspace,
  selectedWorkspaceCwd,
  shortcutDisabled,
  editorRef,
  guardLeave,
  closePanel,
  showChat,
  closeMobileDrawer,
  expandMobileComposerIfCollapsed,
}: UseAppCommandPaletteArgs): CommandPaletteContextProps {
  const onRunCommand = useCallback(
    (command: CommandInfo, mode: 'insert' | 'execute') =>
      runPaletteSlashCommand(command, mode, {
        editorRef,
        guardLeave,
        closePanel,
        showChat,
        closeMobileDrawer,
        expandMobileComposerIfCollapsed,
      }),
    [
      closeMobileDrawer,
      closePanel,
      editorRef,
      expandMobileComposerIfCollapsed,
      guardLeave,
      showChat,
    ],
  );

  const navigateToPlugins = useNavigateToPlugins(
    setPluginInitialTab,
    setPluginWorkspaceCwd,
    setPluginNavigationRequest,
    closeMobileDrawer,
    openPanel,
  );
  const openSkills = useCallback(() => {
    guardLeave(() => {
      navigateToPlugins('skills');
    });
  }, [guardLeave, navigateToPlugins]);

  return useMemo<CommandPaletteContextProps>(
    () => ({
      languageAction,
      workspaceSettings,
      settingsAvailable,
      projectFeaturesAvailable,
      settingsPresentation,
      workspaceSettingsWritable,
      hasLiveSetup,
      hasModelManagement,
      commands,
      onOpenSettingTarget,
      onRunCommand,
      onOpenSkills: projectFeaturesAvailable ? openSkills : undefined,
      onOpenTokenUsage,
      onOpenContextUsage,
      onSelectWorkspace,
      selectedWorkspaceCwd,
      shortcutDisabled,
    }),
    [
      commands,
      hasLiveSetup,
      hasModelManagement,
      onOpenContextUsage,
      onOpenSettingTarget,
      onOpenTokenUsage,
      onRunCommand,
      onSelectWorkspace,
      openSkills,
      projectFeaturesAvailable,
      selectedWorkspaceCwd,
      settingsAvailable,
      settingsPresentation,
      shortcutDisabled,
      languageAction,
      workspaceSettings,
      workspaceSettingsWritable,
    ],
  );
}

export function gate<T>(visible: boolean, value: T | undefined): T | undefined {
  return visible ? value : undefined;
}

export interface SidebarPaletteBridge {
  onNewSession: (workspaceCwd?: string) => Promise<boolean> | boolean;
  overloadPaused?: boolean;
  onSelectWorkspace?: (workspaceCwd: string | undefined) => void;
  selectedWorkspaceCwd?: string | null;
  onOpenSettings?: () => void;
  canOpenSettings?: boolean;
  onOpenPlugins?: () => void;
  onOpenScheduledTasks?: () => void;
  onOpenEventInbox?: () => void;
  onOpenSessions?: () => void;
  canOpenSessionsOverview?: boolean;
  onOpenWorkspacesOverview?: () => void;
  onOpenPrWatches?: () => void;
  onOpenGoals?: () => void;
  onOpenWorkflows?: () => void;
  onOpenArtifacts?: () => void;
  onOpenDaemonStatus?: () => void;
  projectFeaturesEnabled?: boolean;
  paletteNav?: SidebarPaletteNavInfo;
}

export interface SidebarPaletteNavInfo {
  projectFeaturesEnabled: boolean;
  primaryNavItems: ReadonlySet<string>;
  footerItems: ReadonlySet<string>;
}

let cachedNavInfo: {
  projectFeaturesEnabled: boolean;
  primaryNavItems: ReadonlySet<string>;
  footerItems: ReadonlySet<string>;
  value: SidebarPaletteNavInfo;
} | null = null;

export function navInfo(
  projectFeaturesEnabled: boolean,
  primaryNavItems: ReadonlySet<string>,
  footerItems: ReadonlySet<string>,
): SidebarPaletteNavInfo {
  if (
    cachedNavInfo &&
    cachedNavInfo.projectFeaturesEnabled === projectFeaturesEnabled &&
    cachedNavInfo.primaryNavItems === primaryNavItems &&
    cachedNavInfo.footerItems === footerItems
  ) {
    return cachedNavInfo.value;
  }
  const value = { projectFeaturesEnabled, primaryNavItems, footerItems };
  cachedNavInfo = {
    projectFeaturesEnabled,
    primaryNavItems,
    footerItems,
    value,
  };
  return value;
}

export function mergeSidebarCommandPalette(
  appPalette: CommandPaletteContextProps | undefined,
  sidebar: SidebarPaletteBridge,
): CommandPaletteContextProps | undefined {
  if (!appPalette) return undefined;
  const nav = sidebar.paletteNav;
  const project =
    nav?.projectFeaturesEnabled ??
    sidebar.projectFeaturesEnabled ??
    appPalette.projectFeaturesAvailable ??
    true;
  const navHas = (key: string) => nav?.primaryNavItems.has(key) ?? true;
  const footerHas = (key: string) => nav?.footerItems.has(key) ?? true;
  const openPlugins =
    appPalette.onOpenPlugins ??
    (project && navHas('plugins') ? sidebar.onOpenPlugins : undefined);
  return {
    ...appPalette,
    onNewSession: appPalette.onNewSession ?? sidebar.onNewSession,
    overloadPaused: appPalette.overloadPaused ?? sidebar.overloadPaused,
    onSelectWorkspace:
      appPalette.onSelectWorkspace ?? sidebar.onSelectWorkspace,
    selectedWorkspaceCwd:
      'selectedWorkspaceCwd' in appPalette
        ? appPalette.selectedWorkspaceCwd
        : sidebar.selectedWorkspaceCwd,
    onOpenSettings:
      appPalette.onOpenSettings ??
      (sidebar.canOpenSettings === false ||
      appPalette.settingsAvailable === false ||
      !footerHas('settings')
        ? undefined
        : sidebar.onOpenSettings),
    onOpenPlugins: openPlugins,
    onOpenSkills:
      appPalette.onOpenSkills && openPlugins
        ? appPalette.onOpenSkills
        : undefined,
    onOpenScheduledTasks:
      appPalette.onOpenScheduledTasks ??
      (project && navHas('scheduledTasks')
        ? sidebar.onOpenScheduledTasks
        : undefined),
    onOpenEventInbox:
      appPalette.onOpenEventInbox ??
      (project && navHas('eventInbox') ? sidebar.onOpenEventInbox : undefined),
    onOpenSessions:
      appPalette.onOpenSessions ??
      (project &&
      sidebar.canOpenSessionsOverview !== false &&
      footerHas('sessionsOverview')
        ? sidebar.onOpenSessions
        : undefined),
    onOpenWorkspacesOverview:
      appPalette.onOpenWorkspacesOverview ??
      (footerHas('workspacesOverview')
        ? sidebar.onOpenWorkspacesOverview
        : undefined),
    onOpenPrWatches:
      appPalette.onOpenPrWatches ??
      (project && navHas('prWatches') ? sidebar.onOpenPrWatches : undefined),
    onOpenGoals:
      appPalette.onOpenGoals ??
      (project && navHas('goals') ? sidebar.onOpenGoals : undefined),
    onOpenWorkflows:
      appPalette.onOpenWorkflows ??
      (project && navHas('workflows') ? sidebar.onOpenWorkflows : undefined),
    onOpenArtifacts:
      appPalette.onOpenArtifacts ??
      (project && navHas('artifacts') ? sidebar.onOpenArtifacts : undefined),
    onOpenDaemonStatus:
      appPalette.onOpenDaemonStatus ??
      (footerHas('daemonStatus') ? sidebar.onOpenDaemonStatus : undefined),
  };
}

export type { CommandPaletteContextProps } from './command-palette-items';

export function useSidebarPalette(
  appPalette: CommandPaletteContextProps | undefined,
  searchEnabled: boolean,
  searchOpen: boolean,
  setSearchOpen: (open: boolean) => void,
  searchTriggerRef: MutableRefObject<HTMLElement | null>,
  onSearchQueryChange: ((query: string) => void) | undefined,
  sidebar: SidebarPaletteBridge,
): CommandPaletteContextProps | undefined {
  const handleOpen = useCallback(
    (trigger: HTMLElement | null) => {
      searchTriggerRef.current = trigger;
      setSearchOpen(true);
    },
    [searchTriggerRef, setSearchOpen],
  );
  const handleClose = useCallback(() => {
    setSearchOpen(false);
    onSearchQueryChange?.('');
    const restoreTarget = searchTriggerRef.current;
    if (restoreTarget && typeof window !== 'undefined') {
      window.requestAnimationFrame(() => {
        if (restoreTarget.isConnected) restoreTarget.focus();
      });
    }
  }, [onSearchQueryChange, searchTriggerRef, setSearchOpen]);

  useCommandPaletteShortcut({
    enabled: searchEnabled,
    open: searchOpen,
    disabled: appPalette?.shortcutDisabled,
    onOpen: handleOpen,
    onClose: handleClose,
  });

  const {
    onNewSession,
    overloadPaused,
    onSelectWorkspace,
    selectedWorkspaceCwd,
    onOpenSettings,
    canOpenSettings,
    onOpenPlugins,
    onOpenScheduledTasks,
    onOpenEventInbox,
    onOpenSessions,
    canOpenSessionsOverview,
    onOpenWorkspacesOverview,
    onOpenPrWatches,
    onOpenGoals,
    onOpenWorkflows,
    onOpenArtifacts,
    onOpenDaemonStatus,
    projectFeaturesEnabled,
    paletteNav,
  } = sidebar;
  const merged = useMemo(
    () =>
      mergeSidebarCommandPalette(appPalette, {
        onNewSession,
        overloadPaused,
        onSelectWorkspace,
        selectedWorkspaceCwd,
        onOpenSettings,
        canOpenSettings,
        onOpenPlugins,
        onOpenScheduledTasks,
        onOpenEventInbox,
        onOpenSessions,
        canOpenSessionsOverview,
        onOpenWorkspacesOverview,
        onOpenPrWatches,
        onOpenGoals,
        onOpenWorkflows,
        onOpenArtifacts,
        onOpenDaemonStatus,
        projectFeaturesEnabled,
        paletteNav,
      }),
    [
      appPalette,
      onNewSession,
      overloadPaused,
      onSelectWorkspace,
      selectedWorkspaceCwd,
      onOpenSettings,
      canOpenSettings,
      onOpenPlugins,
      onOpenScheduledTasks,
      onOpenEventInbox,
      onOpenSessions,
      canOpenSessionsOverview,
      onOpenWorkspacesOverview,
      onOpenPrWatches,
      onOpenGoals,
      onOpenWorkflows,
      onOpenArtifacts,
      onOpenDaemonStatus,
      projectFeaturesEnabled,
      paletteNav,
    ],
  );
  return merged;
}
