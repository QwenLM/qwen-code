/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback, useMemo } from 'react';
import { notifyGeneratedUiSettingChange } from '../../../generated-ui/setting-change.js';
import { useDaemonWorkspaceEventSignals } from '../../session/DaemonSessionProvider.js';
import { useDaemonWorkspace } from '../DaemonWorkspaceProvider.js';
import type { DaemonResourceOptions } from '../types.js';
import { useDaemonResource } from './useDaemonResource.js';
import { useWorkspaceEventReload } from './useWorkspaceEventReload.js';

interface DaemonSettingsOptions extends DaemonResourceOptions {
  workspaceCwd?: string;
}

export function useDaemonSettings(options: DaemonSettingsOptions = {}) {
  const { actions: workspaceActions, baseUrl, client } = useDaemonWorkspace();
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
          ? await workspaceClient.setWorkspaceSetting('workspace', key, value)
          : await workspaceActions.setWorkspaceSetting(scope, key, value);
      if (key === 'experimental.generatedUi')
        notifyGeneratedUiSettingChange(baseUrl, true);
      return result;
    },
    [baseUrl, workspaceActions, workspaceClient],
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
