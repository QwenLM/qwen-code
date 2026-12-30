/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback, useRef, type DependencyList } from 'react';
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

export function useGuardedCallback<Args extends unknown[]>(
  callback: (...args: Args) => void,
  deps: DependencyList,
  onCancel?: (reason: 'user' | 'busy', ...args: Args) => void,
): (...args: Args) => void {
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const guarded = useCallback(callback, deps);
  const cancelRef = useRef(onCancel);
  cancelRef.current = onCancel;
  return useCallback(
    (...args: Args) => {
      runNavigationWithGuard(
        () => guarded(...args),
        (reason) => {
          cancelRef.current?.(reason === 'busy' ? 'busy' : 'user', ...args);
        },
      );
    },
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
  openPanel: (panel: 'plugins') => void,
): (tab: PluginsTab, workspaceCwd?: string) => void {
  return useCallback(
    (tab: PluginsTab, workspaceCwd?: string) => {
      runNavigationWithGuard(() => {
        setPluginInitialTab(tab);
        if (workspaceCwd !== undefined) {
          setPluginWorkspaceCwd(workspaceCwd);
        }
        setPluginNavigationRequest((n) => (n ?? 0) + 1);
        closeMobileDrawer();
        openPanel('plugins');
      });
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
