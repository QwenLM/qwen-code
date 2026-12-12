/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback, useMemo } from 'react';
import type { DaemonSettingDescriptor } from '@qwen-code/sdk/daemon';
import { useDaemonWorkspaceEventSignals } from '../../session/DaemonSessionProvider.js';
import { useDaemonWorkspace } from '../DaemonWorkspaceProvider.js';
import type { DaemonResourceOptions } from '../types.js';
import { useDaemonResource } from './useDaemonResource.js';
import { useWorkspaceEventReload } from './useWorkspaceEventReload.js';

interface DaemonSettingsOptions extends DaemonResourceOptions {
  workspaceCwd?: string;
}

// A fresh `[]` per render would change identity on every render while the
// resource has no data, so any consumer keyed on `settings` re-runs forever.
const NO_SETTINGS: DaemonSettingDescriptor[] = [];

export function useDaemonSettings(options: DaemonSettingsOptions = {}) {
  const { actions: workspaceActions, client } = useDaemonWorkspace();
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
    (scope, key, value) => {
      if (scope === 'workspace' && workspaceClient) {
        return workspaceClient.setWorkspaceSetting('workspace', key, value);
      }
      return workspaceActions.setWorkspaceSetting(scope, key, value);
    },
    [workspaceActions, workspaceClient],
  );
  const unsetValue = useCallback<typeof workspaceActions.unsetWorkspaceSetting>(
    (scope, key) => {
      if (scope === 'workspace' && workspaceClient) {
        return workspaceClient.unsetWorkspaceSetting('workspace', key);
      }
      return workspaceActions.unsetWorkspaceSetting(scope, key);
    },
    [workspaceActions, workspaceClient],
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
    settings: result.data?.settings ?? NO_SETTINGS,
    setValue,
    unsetValue,
  };
}
