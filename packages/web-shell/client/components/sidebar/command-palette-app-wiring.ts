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
import { useCommandPaletteShortcut } from './use-command-palette-shortcut';

export interface RunPaletteCommandDeps {
  editorRef: MutableRefObject<EditorHandle | null>;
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
}

export interface UseAppCommandPaletteArgs extends RunPaletteCommandDeps {
  workspaceSettings: readonly DaemonSettingDescriptor[];
  settingsAvailable: boolean;
  settingsPresentation: WebShellSettingsOptions | undefined;
  workspaceSettingsWritable: boolean;
  hasLiveSetup: boolean;
  hasModelManagement: boolean;
  commands: readonly CommandInfo[];
  onOpenSettingTarget: (target: CommandPaletteSettingTarget) => void;
  projectFeaturesAvailable: boolean;
  setPluginInitialTab: (tab: 'skills') => void;
  openPanel: (panel: 'plugins') => void;
  onOpenTokenUsage: (() => void) | undefined;
  onOpenContextUsage: (() => void) | undefined;
  onSelectWorkspace?: (workspaceCwd: string | undefined) => void;
  selectedWorkspaceCwd?: string | null;
  shortcutDisabled: boolean;
}

export function useAppCommandPalette({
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
  openPanel,
  onOpenTokenUsage,
  onOpenContextUsage,
  onSelectWorkspace,
  selectedWorkspaceCwd,
  shortcutDisabled,
  editorRef,
  closePanel,
  showChat,
  closeMobileDrawer,
  expandMobileComposerIfCollapsed,
}: UseAppCommandPaletteArgs): CommandPaletteContextProps {
  const onRunCommand = useCallback(
    (command: CommandInfo, mode: 'insert' | 'execute') =>
      runPaletteSlashCommand(command, mode, {
        editorRef,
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
      showChat,
    ],
  );

  const openSkills = useCallback(() => {
    setPluginInitialTab('skills');
    closeMobileDrawer();
    openPanel('plugins');
  }, [closeMobileDrawer, openPanel, setPluginInitialTab]);

  return useMemo<CommandPaletteContextProps>(
    () => ({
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
      workspaceSettings,
      workspaceSettingsWritable,
    ],
  );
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
}

export function mergeSidebarCommandPalette(
  appPalette: CommandPaletteContextProps | undefined,
  sidebar: SidebarPaletteBridge,
): CommandPaletteContextProps | undefined {
  if (!appPalette) return undefined;
  const project =
    sidebar.projectFeaturesEnabled ??
    appPalette.projectFeaturesAvailable ??
    true;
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
      appPalette.settingsAvailable === false
        ? undefined
        : sidebar.onOpenSettings),
    onOpenPlugins:
      appPalette.onOpenPlugins ?? (project ? sidebar.onOpenPlugins : undefined),
    onOpenScheduledTasks:
      appPalette.onOpenScheduledTasks ??
      (project ? sidebar.onOpenScheduledTasks : undefined),
    onOpenEventInbox: appPalette.onOpenEventInbox ?? sidebar.onOpenEventInbox,
    onOpenSessions:
      appPalette.onOpenSessions ??
      (project && sidebar.canOpenSessionsOverview !== false
        ? sidebar.onOpenSessions
        : undefined),
    onOpenWorkspacesOverview:
      appPalette.onOpenWorkspacesOverview ?? sidebar.onOpenWorkspacesOverview,
    onOpenPrWatches:
      appPalette.onOpenPrWatches ??
      (project ? sidebar.onOpenPrWatches : undefined),
    onOpenGoals:
      appPalette.onOpenGoals ?? (project ? sidebar.onOpenGoals : undefined),
    onOpenWorkflows:
      appPalette.onOpenWorkflows ??
      (project ? sidebar.onOpenWorkflows : undefined),
    onOpenArtifacts:
      appPalette.onOpenArtifacts ??
      (project ? sidebar.onOpenArtifacts : undefined),
    onOpenDaemonStatus:
      appPalette.onOpenDaemonStatus ?? sidebar.onOpenDaemonStatus,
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

  return mergeSidebarCommandPalette(appPalette, sidebar);
}
