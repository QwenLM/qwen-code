/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import type { SidebarSessionSource } from './SessionSourceTabs';
import { SESSION_LIST_PAGE_SIZE } from '../../constants/sessions';
import { useWebShellSessions } from '../../session-catalog/session-catalog-hooks';
import type { SessionSort } from './session-display-options';
import { shouldLoadPrimaryPinnedFallback } from './sidebar-workspace-priority';

export interface UsePrimaryPinnedCatalogOptions {
  loadPinnedSessions: boolean;
  includePrimaryWorkspaceSessions: boolean;
  sessionCatalogRequestsEnabled: boolean;
  liveStateEnabled: boolean;
  nextCursor: string | undefined;
  truncated: boolean | undefined;
  error: boolean | undefined;
  sourceType?: SidebarSessionSource;
  groupByParent?: boolean;
  sortBy?: SessionSort;
}

export function usePrimaryPinnedCatalog({
  loadPinnedSessions,
  includePrimaryWorkspaceSessions,
  sessionCatalogRequestsEnabled,
  liveStateEnabled,
  nextCursor,
  truncated,
  error,
  sourceType,
  groupByParent,
  sortBy,
}: UsePrimaryPinnedCatalogOptions) {
  const enabled = shouldLoadPrimaryPinnedFallback({
    loadPinnedSessions,
    includePrimaryWorkspaceSessions,
    liveStateEnabled,
    nextCursor,
    truncated,
    error,
  });
  return useWebShellSessions({
    autoLoad: sessionCatalogRequestsEnabled && enabled,
    enabled,
    pageSize: SESSION_LIST_PAGE_SIZE,
    archiveState: 'active',
    ...(groupByParent ? { groupByParent: true } : {}),
    ...(sortBy !== undefined ? { sortBy } : {}),
    ...(sourceType ? { sourceType } : {}),
    view: 'organized',
    group: 'pinned',
  });
}
