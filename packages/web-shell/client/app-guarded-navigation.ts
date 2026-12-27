/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback } from 'react';
import { runNavigationWithGuard } from './unsaved-navigation-guard';

type PluginsTab = 'extensions' | 'mcp' | 'skills';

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
