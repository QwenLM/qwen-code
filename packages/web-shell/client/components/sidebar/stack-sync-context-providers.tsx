/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { ReactNode } from 'react';
import type { DaemonClient } from '@qwen-code/sdk/daemon';
import { useStackCatalogSessionsSource } from '../../session-catalog/use-stack-catalog-sessions';
import {
  StackCatalogSessionsContext,
  StackSyncFollowUpContext,
  type StackSyncFollowUpHandler,
} from './session-pr-stack-context';

export interface StackSyncContextProvidersProps {
  stackSyncFollowUp?: StackSyncFollowUpHandler;
  workspaceClient: DaemonClient | undefined;
  children: ReactNode;
}

export function StackSyncContextProviders({
  stackSyncFollowUp,
  workspaceClient,
  children,
}: StackSyncContextProvidersProps) {
  const stackCatalogSessionsSource =
    useStackCatalogSessionsSource(workspaceClient);
  return (
    <StackSyncFollowUpContext.Provider value={stackSyncFollowUp}>
      <StackCatalogSessionsContext.Provider value={stackCatalogSessionsSource}>
        {children}
      </StackCatalogSessionsContext.Provider>
    </StackSyncFollowUpContext.Provider>
  );
}
