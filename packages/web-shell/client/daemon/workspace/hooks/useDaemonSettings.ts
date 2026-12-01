/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback, useContext, useMemo } from 'react';
import {
  GENERATED_UI_SETTING_KEY,
  McpAppGeneratedUiOwnerContext,
} from '../../../mcpAppHostContext.js';
import { useDaemonWorkspaceEventSignals } from '../../session/DaemonSessionProvider.js';
import { useDaemonWorkspace } from '../DaemonWorkspaceProvider.js';
import type { DaemonResourceOptions } from '../types.js';
import { useDaemonResource } from './useDaemonResource.js';
import { useWorkspaceEventReload } from './useWorkspaceEventReload.js';

interface DaemonSettingsOptions extends DaemonResourceOptions {
  workspaceCwd?: string;
}

export function useDaemonSettings(options: DaemonSettingsOptions = {}) {
  const {
    actions: workspaceActions,
    baseUrl,
    capabilities,
    client,
    token,
  } = useDaemonWorkspace();
  const refreshGeneratedUiSetting = useContext(
    McpAppGeneratedUiOwnerContext,
  )?.refreshSetting;
  const primaryWorkspaceCwd = capabilities?.workspaceCwd;
  const { workspaceCwd: requestedWorkspaceCwd, ...resourceOptions } = options;
  const workspaceClient = useMemo(
    () =>
      requestedWorkspaceCwd
        ? client.workspaceByCwd(requestedWorkspaceCwd)
        : undefined,
    [client, requestedWorkspaceCwd],
  );
  const load = useCallback(
    () =>
      workspaceClient
        ? workspaceClient.workspaceSettings()
        : workspaceActions.loadSettingsStatus(),
    [workspaceActions, workspaceClient],
  );
  const result = useDaemonResource(load, resourceOptions);
  const setValue = useCallback<typeof workspaceActions.setWorkspaceSetting>(
    async (scope, key, value) => {
      const result =
        scope === 'workspace' && workspaceClient
          ? await workspaceClient.setWorkspaceSetting(scope, key, value)
          : await workspaceActions.setWorkspaceSetting(scope, key, value);
      const workspaceCwd =
        scope === 'workspace'
          ? (requestedWorkspaceCwd ?? primaryWorkspaceCwd)
          : undefined;
      if (
        key === GENERATED_UI_SETTING_KEY &&
        (scope === 'user' || workspaceCwd !== undefined)
      ) {
        await refreshGeneratedUiSetting?.({
          client,
          baseUrl,
          token,
          primaryWorkspaceCwd,
          workspaceCwd,
        });
      }
      return result;
    },
    [
      baseUrl,
      client,
      primaryWorkspaceCwd,
      refreshGeneratedUiSetting,
      requestedWorkspaceCwd,
      token,
      workspaceActions,
      workspaceClient,
    ],
  );
  const signals = useDaemonWorkspaceEventSignals();
  useWorkspaceEventReload(
    signals?.settingsVersion,
    result.reload,
    resourceOptions.autoLoad === true || result.data !== undefined,
  );
  return {
    ...result,
    status: result.data,
    settings: result.data?.settings ?? [],
    setValue,
  };
}
