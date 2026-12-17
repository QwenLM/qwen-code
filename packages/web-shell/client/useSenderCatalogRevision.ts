/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { DaemonClient } from '@qwen-code/sdk/daemon';
import { useCallback, useMemo, useSyncExternalStore } from 'react';
import { getSessionCatalogStore } from './session-catalog/session-catalog-store';

export function useSenderCatalogRevision(
  client: DaemonClient | undefined,
): number {
  const catalog = useMemo(
    () => (client ? getSessionCatalogStore(client) : undefined),
    [client],
  );
  const subscribe = useCallback(
    (listener: () => void) =>
      catalog ? catalog.subscribeCatalog(listener) : () => undefined,
    [catalog],
  );
  const getRevision = useCallback(
    () => catalog?.getCatalogRevision() ?? 0,
    [catalog],
  );
  return useSyncExternalStore(subscribe, getRevision, () => 0);
}
