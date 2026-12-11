/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback, useRef } from 'react';
import type { DaemonWorkspaceProviderStatus } from '@qwen-code/sdk/daemon';
import { useDaemonWorkspaceEventSignals } from '../../session/DaemonSessionProvider.js';
import { useDaemonWorkspaceActions } from '../DaemonWorkspaceProvider.js';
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
 * Delegates to `workspaceActions.loadProviders(workspaceCwd)` so the action's
 * timeout wrapper and routing stay the single source of truth.
 */
export function useDaemonProviders(options: DaemonProvidersOptions = {}) {
  const workspaceActions = useDaemonWorkspaceActions();
  const { workspaceCwd, ...resourceOptions } = options;
  // The resource keeps the previous error until the next load settles, and a
  // failed load leaves no payload to attribute it by. Stamp the cwd of the
  // latest failing attempt so a retarget cannot show the old workspace's error.
  const attemptRef = useRef(0);
  const errorCwdRef = useRef<string | undefined>(undefined);
  const load = useCallback(async () => {
    const seq = ++attemptRef.current;
    try {
      const result = await workspaceActions.loadProviders(workspaceCwd);
      if (seq === attemptRef.current) errorCwdRef.current = undefined;
      return result;
    } catch (error) {
      if (seq === attemptRef.current) errorCwdRef.current = workspaceCwd;
      throw error;
    }
  }, [workspaceActions, workspaceCwd]);
  const result = useDaemonResource(load, resourceOptions);
  const signals = useDaemonWorkspaceEventSignals();
  useWorkspaceEventReload(
    signals?.settingsVersion,
    result.reload,
    resourceOptions.enabled !== false &&
      (resourceOptions.autoLoad === true || result.data !== undefined),
    resourceOptions.autoLoad === true,
  );
  // Guard unconditionally: retargeting from `/a` back to no cwd must also blank
  // the previous workspace's payload, not expose it as the session catalog.
  const data =
    result.data && result.data.workspaceCwd === workspaceCwd
      ? result.data
      : undefined;
  const error =
    result.error && errorCwdRef.current === workspaceCwd
      ? result.error
      : undefined;
  return {
    ...result,
    data,
    error,
    status: data,
    providers: data?.providers ?? NO_PROVIDERS,
    current: data?.current,
  };
}
