/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { SESSION_LIST_PAGE_SIZE } from '../../constants/sessions';
import { useWebShellSessions } from '../../session-catalog/session-catalog-hooks';
import { shouldLoadPrimaryPinnedFallback } from './sidebar-workspace-priority';

export interface UsePrimaryPinnedCatalogOptions {
  loadPinnedSessions: boolean;
  includePrimaryWorkspaceSessions: boolean;
  sessionCatalogRequestsEnabled: boolean;
  liveStateEnabled: boolean;
  nextCursor: string | undefined;
  truncated: boolean | undefined;
  error: boolean | undefined;
  sourceType?: 'default' | 'channel';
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
    ...(sourceType ? { sourceType } : {}),
    view: 'organized',
    group: 'pinned',
  });
}
