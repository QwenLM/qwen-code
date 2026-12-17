/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback, useSyncExternalStore } from 'react';
import type { SessionCatalogStore } from '../../session-catalog/session-catalog-store';

export function useLiveSessionCommandsWake(
  sessionCatalogStore: SessionCatalogStore,
  workspaceCwds: readonly string[],
): void {
  const subscribe = useCallback(
    (listener: () => void) => {
      const unsubscribes = workspaceCwds.map((workspaceCwd) =>
        sessionCatalogStore.subscribeLiveSessions(workspaceCwd, listener),
      );
      return () => {
        for (const unsubscribe of unsubscribes) unsubscribe();
      };
    },
    [sessionCatalogStore, workspaceCwds],
  );
  useSyncExternalStore(
    subscribe,
    () =>
      workspaceCwds
        .map(
          (workspaceCwd) =>
            `${workspaceCwd}:${sessionCatalogStore.getLiveSessionRevision(workspaceCwd) ?? ''}`,
        )
        .join('\u0000'),
    () => '',
  );
}
