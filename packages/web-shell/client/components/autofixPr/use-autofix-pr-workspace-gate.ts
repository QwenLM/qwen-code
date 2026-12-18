/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback, useMemo } from 'react';
import type { AutofixPrWatchesState } from '../../hooks/useAutofixPrWatches';

type WorkspaceWatchState = Pick<
  AutofixPrWatchesState,
  'loaded' | 'lists' | 'failedWorkspaceKeys' | 'workspaceErrors'
>;

export function useAutofixPrWorkspaceGate(
  watches: WorkspaceWatchState,
  resolveKey: (workspaceCwd?: string) => string | undefined,
) {
  const { loaded, lists, failedWorkspaceKeys, workspaceErrors } = watches;
  const isReady = useCallback(
    (workspaceCwd?: string) => {
      if (!loaded) return false;
      const key = resolveKey(workspaceCwd);
      return (
        key !== undefined && lists.has(key) && !failedWorkspaceKeys.has(key)
      );
    },
    [failedWorkspaceKeys, lists, loaded, resolveKey],
  );
  const errorForWorkspace = useCallback(
    (workspaceCwd?: string) => {
      const key = resolveKey(workspaceCwd);
      return key === undefined ? null : (workspaceErrors.get(key) ?? null);
    },
    [resolveKey, workspaceErrors],
  );
  return useMemo(
    () => ({ isReady, errorForWorkspace }),
    [errorForWorkspace, isReady],
  );
}
