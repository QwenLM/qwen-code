/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback, useMemo } from 'react';
import type { DaemonWorkspaceProviderStatus } from '@qwen-code/sdk/daemon';
import { useDaemonWorkspaceEventSignals } from '../../session/DaemonSessionProvider.js';
import {
  useDaemonWorkspace,
  useDaemonWorkspaceActions,
} from '../DaemonWorkspaceProvider.js';
import type { DaemonResourceOptions } from '../types.js';
import { useDaemonResource } from './useDaemonResource.js';
import { useWorkspaceEventReload } from './useWorkspaceEventReload.js';

interface DaemonProvidersOptions extends DaemonResourceOptions {
  workspaceCwd?: string;
}

// A fresh `[]` per render would change identity on every render while the
// resource has no data, so any consumer keyed on `providers` re-runs forever.
const NO_PROVIDERS: DaemonWorkspaceProviderStatus[] = [];

/**
 * Loads the configured model providers (`GET /workspace/providers`) and reloads
 * whenever a settings change is broadcast — installing or deleting a model both
 * bump the settings version, so the model list stays in sync.
 *
 * `workspaceCwd` reads that workspace's catalog instead, for a picker whose
 * selection is persisted into it rather than into the session's workspace.
 */
export function useDaemonProviders(options: DaemonProvidersOptions = {}) {
  const workspaceActions = useDaemonWorkspaceActions();
  const { client } = useDaemonWorkspace();
  const { workspaceCwd, ...resourceOptions } = options;
  const workspaceClient = useMemo(
    () => (workspaceCwd ? client.workspaceByCwd(workspaceCwd) : undefined),
    [client, workspaceCwd],
  );
  const load = useCallback(
    () =>
      workspaceClient
        ? workspaceClient.workspaceProviders()
        : workspaceActions.loadProviders(),
    [workspaceActions, workspaceClient],
  );
  const result = useDaemonResource(load, resourceOptions);
  const signals = useDaemonWorkspaceEventSignals();
  useWorkspaceEventReload(
    signals?.settingsVersion,
    result.reload,
    resourceOptions.enabled !== false &&
      (resourceOptions.autoLoad === true || result.data !== undefined),
    resourceOptions.autoLoad === true,
  );
  // The resource keeps the previous payload until the next load resolves, so a
  // picker retargeted at another workspace would briefly list the old one's
  // models. Same guard the image-model catalog applies.
  const data =
    workspaceCwd && result.data && result.data.workspaceCwd !== workspaceCwd
      ? undefined
      : result.data;
  return {
    ...result,
    status: data,
    providers: data?.providers ?? NO_PROVIDERS,
    current: data?.current,
  };
}
