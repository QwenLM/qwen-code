/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { ReactNode } from 'react';
import { useStackCatalogSessionsSource } from '../../session-catalog/use-stack-catalog-sessions';
import { useOptionalWorkspaceRuntime } from '../../utils/workspace-context';
export {
  useAppStackSyncFollowUp,
  type StackSyncSubmitOutcome,
} from './use-app-stack-sync-follow-up';
import {
  StackCatalogSessionsContext,
  StackSyncFollowUpContext,
  type StackSyncFollowUpHandler,
} from './session-pr-stack-context';

export interface StackSyncContextProvidersProps {
  stackSyncFollowUp?: StackSyncFollowUpHandler;
  children: ReactNode;
}

export function StackSyncContextProviders({
  stackSyncFollowUp,
  children,
}: StackSyncContextProvidersProps) {
  const workspaceClient = useOptionalWorkspaceRuntime()?.client;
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
