/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback, useMemo, useSyncExternalStore } from 'react';
import type { DaemonClient } from '@qwen-code/sdk/daemon';
import { getSessionCatalogStore } from '../session-catalog/session-catalog-store.js';

export function useLiveBackgroundTaskFlag(
  client: DaemonClient,
  sessionId: string | undefined,
  workspaceCwds: readonly string[] | undefined,
): boolean | undefined {
  const store = useMemo(() => getSessionCatalogStore(client), [client]);
  const cwdsKey = workspaceCwds
    ? [...new Set(workspaceCwds)].sort().join('\0')
    : '';
  const cwds = useMemo(() => (cwdsKey ? cwdsKey.split('\0') : []), [cwdsKey]);
  const active = Boolean(sessionId && cwds.length > 0);
  const subscribe = useCallback(
    (listener: () => void) => {
      if (!active) return () => undefined;
      const unsubscribes = cwds.map((cwd) =>
        store.subscribeLiveSessionObservations(cwd, listener),
      );
      return () => {
        for (const unsubscribe of unsubscribes) unsubscribe();
      };
    },
    [active, cwds, store],
  );
  const getSnapshot = useCallback(() => {
    if (!sessionId) return undefined;
    for (const cwd of cwds) {
      const live = store.getLiveSession(cwd, sessionId);
      if (live !== undefined) return live.hasRunningBackgroundTasks;
    }
    return undefined;
  }, [cwds, sessionId, store]);
  return useSyncExternalStore(subscribe, getSnapshot, () => undefined);
}
