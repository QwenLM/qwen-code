/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback } from 'react';
import type { DaemonWorkspaceProviderStatus } from '@qwen-code/sdk/daemon';
import { useDaemonWorkspaceEventSignals } from '../../session/DaemonSessionProvider.js';
import { useDaemonWorkspaceActions } from '../DaemonWorkspaceProvider.js';
import type { DaemonResourceOptions } from '../types.js';
import { useCwdAttributedLoader } from './useCwdAttributedLoader.js';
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
 * Delegates to `workspaceActions.loadProviders(workspaceCwd)` so the action's
 * timeout wrapper and routing stay the single source of truth.
 */
export function useDaemonProviders(options: DaemonProvidersOptions = {}) {
  const workspaceActions = useDaemonWorkspaceActions();
  const { workspaceCwd, ...resourceOptions } = options;
  const loadProviders = useCallback(
    (cwd?: string) => workspaceActions.loadProviders(cwd),
    [workspaceActions],
  );
  const { load, isCurrentData, isCurrentError } = useCwdAttributedLoader(
    loadProviders,
    workspaceCwd,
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
  // The daemon always echoes `workspaceCwd`, including on the session read, so
  // attribution comes from the settling request, not from the payload's field.
  const data = isCurrentData() ? result.data : undefined;
  const error = isCurrentError() ? result.error : undefined;
  return {
    ...result,
    data,
    error,
    status: data,
    providers: data?.providers ?? NO_PROVIDERS,
    current: data?.current,
  };
}
