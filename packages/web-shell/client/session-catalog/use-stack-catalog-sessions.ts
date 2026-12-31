/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useMemo } from 'react';
import type { DaemonClient } from '@qwen-code/sdk/daemon';
import {
  getSessionCatalogStore,
  peekSessionCatalogWorkspaceSessions,
} from './session-catalog-store';
import {
  EMPTY_STACK_CATALOG_SESSIONS,
  type StackCatalogSessionsSource,
} from '../components/sidebar/session-pr-stack-context';

/**
 * Interactive-only factory that exposes passive cached-catalog reads for stack
 * derivation. Kept out of `session-pr-stack-context.ts` so the managed-host
 * bundle never pulls `session-catalog-store` (and its daemon `availability.js`
 * value import) into its value-import graph.
 */
export function useStackCatalogSessionsSource(
  client: DaemonClient | undefined,
): StackCatalogSessionsSource | undefined {
  return useMemo(() => createStackCatalogSessionsSource(client), [client]);
}

export function createStackCatalogSessionsSource(
  client: DaemonClient | undefined,
): StackCatalogSessionsSource | undefined {
  if (!client) return undefined;
  const store = getSessionCatalogStore(client);
  return {
    subscribe: (listener) => store.subscribeCatalog(listener),
    getRevision: () => store.getCatalogRevision(),
    peek: (workspaceCwd) =>
      workspaceCwd
        ? peekSessionCatalogWorkspaceSessions(client, workspaceCwd)
        : EMPTY_STACK_CATALOG_SESSIONS,
  };
}
