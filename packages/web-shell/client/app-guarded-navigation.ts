/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback, useRef, type DependencyList } from 'react';
import type { WorkspaceManagementTarget } from './components/sidebar/workspaceOverviewModel';
import {
  captureNavigationApproval,
  hasUnsavedNavigationGuard,
  runGuardedCreateSession,
  runNavigationWithGuard,
  runNavigationWithGuardAsync,
  runWithNavigationApprovalAsync,
  type NavigationApproval,
} from './unsaved-navigation-guard';

export {
  captureNavigationApproval,
  hasUnsavedNavigationGuard,
  hasUnsavedNavigationGuard as hasGuard,
  runNavigationWithGuard,
  runNavigationWithGuardAsync,
  runWithNavigationApprovalAsync,
};

type PluginsTab = 'extensions' | 'mcp' | 'skills';

export function useGuardedCallback<Args extends unknown[], T>(
  callback: (...args: Args) => T,
  deps: DependencyList,
  onCancel?: (reason: 'user' | 'busy', ...args: Args) => void,
): (...args: Args) => T extends boolean ? boolean : T | undefined {
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const guarded = useCallback(callback, deps);
  const cancelRef = useRef(onCancel);
  cancelRef.current = onCancel;
  return useCallback(
    (...args: Args) => {
      let ran = false;
      let result: T | undefined;
      runNavigationWithGuard(
        () => {
          ran = true;
          result = guarded(...args);
        },
        (reason) => {
          cancelRef.current?.(reason === 'busy' ? 'busy' : 'user', ...args);
        },
      );
      return (ran ? result : false) as T extends boolean
        ? boolean
        : T | undefined;
    },
    [guarded],
  );
}

export function runGuardedAction<T>(proceed: () => T): T | false {
  let ran = false;
  let result!: T;
  runNavigationWithGuard(() => {
    ran = true;
    result = proceed();
  });
  return ran ? result : false;
}

export function useGuardedPanelOpen<P>(
  openPanel: (panel: P) => boolean,
  deps: DependencyList,
): (panel: P, after?: () => void) => boolean {
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const guarded = useCallback(openPanel, deps);
  return useCallback(
    (panel: P, after?: () => void) =>
      runGuardedAction(() => {
        if (!guarded(panel)) return false;
        after?.();
        return true;
      }),
    [guarded],
  );
}

export function useGuardedCallbackAsync<Args extends unknown[]>(
  callback: (approval: NavigationApproval, ...args: Args) => Promise<void>,
  deps: DependencyList,
): (...args: Args) => Promise<void> {
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const guarded = useCallback(callback, deps);
  return useCallback(
    (...args: Args) =>
      runNavigationWithGuardAsync(() => {
        const approval = captureNavigationApproval();
        return guarded(approval, ...args);
      }),
    [guarded],
  );
}

export function useGuardedCreateSession<Args extends unknown[], T>(
  callback: (...args: Args) => Promise<T>,
  deps: DependencyList = [callback],
): (...args: Args) => Promise<T | false> {
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const guarded = useCallback(callback, deps);
  return useCallback(
    (...args: Args) => runGuardedCreateSession(() => guarded(...args)),
    [guarded],
  );
}

export function useNavigateToPlugins(
  setPluginInitialTab: (tab: PluginsTab) => void,
  setPluginWorkspaceCwd: (workspaceCwd: string | undefined) => void,
  setPluginNavigationRequest: (
    update: (previous: number | undefined) => number,
  ) => void,
  closeMobileDrawer: () => void,
  openPanel: (panel: 'plugins') => unknown,
): (tab: PluginsTab, workspaceCwd?: string) => boolean | undefined {
  return useCallback(
    (tab: PluginsTab, workspaceCwd?: string) => {
      let ran = false;
      let opened = false;
      runNavigationWithGuard(() => {
        ran = true;
        if (openPanel('plugins') === false) return;
        opened = true;
        setPluginInitialTab(tab);
        if (workspaceCwd !== undefined) {
          setPluginWorkspaceCwd(workspaceCwd);
        }
        setPluginNavigationRequest((n) => (n ?? 0) + 1);
        closeMobileDrawer();
      });
      return ran ? opened : undefined;
    },
    [
      closeMobileDrawer,
      openPanel,
      setPluginInitialTab,
      setPluginNavigationRequest,
      setPluginWorkspaceCwd,
    ],
  );
}

interface WorkspaceManagementNavigationDeps {
  openPanel: (panel: 'channels' | 'settings') => unknown;
  navigateToPlugins: (
    tab: PluginsTab,
    workspaceCwd?: string,
  ) => boolean | undefined;
  channelNav: {
    setChannelsWorkspaceCwd: (workspaceCwd: string) => void;
    setChannelsNavigationRequest: (
      update: (previous: number | undefined) => number,
    ) => void;
  };
  setSettingsWorkspaceCwd: (workspaceCwd: string) => void;
  setMemoryDialogWorkspaceCwd: (workspaceCwd: string) => void;
  setShowMemoryDialog: (show: boolean) => void;
  setHooksDialogWorkspaceCwd: (workspaceCwd: string) => void;
  closeMobileDrawer: () => void;
}

export function useWorkspaceManagementNavigation({
  openPanel,
  navigateToPlugins,
  channelNav,
  setSettingsWorkspaceCwd,
  setMemoryDialogWorkspaceCwd,
  setShowMemoryDialog,
  setHooksDialogWorkspaceCwd,
  closeMobileDrawer,
}: WorkspaceManagementNavigationDeps): (
  target: WorkspaceManagementTarget,
  workspaceCwd: string,
) => void {
  return useCallback(
    (target, workspaceCwd) => {
      if (target === 'mcp' || target === 'skills' || target === 'extensions') {
        navigateToPlugins(target, workspaceCwd);
        return;
      }
      if (target === 'channels') {
        runNavigationWithGuard(() => {
          if (openPanel('channels') === false) return;
          channelNav.setChannelsWorkspaceCwd(workspaceCwd);
          channelNav.setChannelsNavigationRequest((n) => (n ?? 0) + 1);
          closeMobileDrawer();
        });
        return;
      }
      if (target === 'settings') {
        runNavigationWithGuard(() => {
          if (openPanel('settings') === false) return;
          setSettingsWorkspaceCwd(workspaceCwd);
          closeMobileDrawer();
        });
        return;
      }
      if (target === 'context') {
        setMemoryDialogWorkspaceCwd(workspaceCwd);
        setShowMemoryDialog(true);
      } else if (target === 'hooks') {
        setHooksDialogWorkspaceCwd(workspaceCwd);
      }
      closeMobileDrawer();
    },
    [
      channelNav,
      closeMobileDrawer,
      navigateToPlugins,
      openPanel,
      setHooksDialogWorkspaceCwd,
      setMemoryDialogWorkspaceCwd,
      setSettingsWorkspaceCwd,
      setShowMemoryDialog,
    ],
  );
}
