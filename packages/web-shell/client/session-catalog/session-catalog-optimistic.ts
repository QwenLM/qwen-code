/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  DaemonSessionListPage,
  DaemonSessionListPageOptions,
  DaemonSessionSummary,
} from '@qwen-code/sdk/daemon';

export const SESSION_CATALOG_CREATED_SYNC_DEBOUNCE_MS = 350;

export interface OptimisticCreatedSessionInput {
  displayName?: string;
  worktree?: DaemonSessionSummary['worktree'];
  branch?: DaemonSessionSummary['branch'];
  createdAt?: string;
  updatedAt?: string;
  clientCount?: number;
  hasActivePrompt?: boolean;
  sourceType?: DaemonSessionSummary['sourceType'];
  parentSessionId?: string;
}

export interface OptimisticCatalogEntryView {
  query: {
    workspaceCwd: string;
    options?: DaemonSessionListPageOptions;
  };
  snapshot: {
    page?: DaemonSessionListPage;
  };
  lastCommittedSeq?: number;
}

export function buildOptimisticCreatedSession(
  workspaceCwd: string,
  sessionId: string,
  displayName: string | undefined,
  metadata?: OptimisticCreatedSessionInput,
): DaemonSessionSummary {
  const nowIso = new Date().toISOString();
  const createdAt = metadata?.createdAt ?? nowIso;
  const updatedAt = metadata?.updatedAt ?? createdAt;
  return {
    sessionId,
    workspaceCwd,
    ...(displayName ? { displayName } : {}),
    ...(metadata?.worktree ? { worktree: metadata.worktree } : {}),
    ...(metadata?.branch ? { branch: metadata.branch } : {}),
    createdAt,
    updatedAt,
    recencyAt: updatedAt,
    clientCount: metadata?.clientCount ?? 1,
    hasActivePrompt: metadata?.hasActivePrompt ?? false,
    ...(metadata?.sourceType ? { sourceType: metadata.sourceType } : {}),
    ...(metadata?.parentSessionId
      ? { parentSessionId: metadata.parentSessionId }
      : {}),
  };
}

export function selectOptimisticCreatedEntries<
  T extends OptimisticCatalogEntryView,
>(
  entries: Iterable<T>,
  workspaceCwd: string,
  optimistic: DaemonSessionSummary,
): T[] {
  return [...entries]
    .filter((entry) => {
      if (entry.query.workspaceCwd !== workspaceCwd || !entry.snapshot.page) {
        return false;
      }
      const opts = entry.query.options;
      if (opts?.cursor !== undefined) return false;
      if (opts?.archiveState === 'archived') return false;
      if (opts?.group !== undefined) return false;
      if (opts?.sourceId !== undefined) return false;
      if (
        opts?.parentSessionId !== undefined &&
        optimistic.parentSessionId !== opts.parentSessionId
      ) {
        return false;
      }
      if (
        opts?.sourceType !== undefined &&
        optimistic.sourceType !== opts.sourceType
      ) {
        return false;
      }
      return true;
    })
    .sort((a, b) => (a.lastCommittedSeq ?? 0) - (b.lastCommittedSeq ?? 0));
}

export function applyOptimisticCreatedSessionToPage(
  page: DaemonSessionListPage,
  workspaceCwd: string,
  sessionId: string,
  optimistic: DaemonSessionSummary,
  displayName: string | undefined,
  metadata: OptimisticCreatedSessionInput | undefined,
  pageSize: number | undefined,
): DaemonSessionListPage {
  const existingIndex = page.sessions.findIndex(
    (session) =>
      session.workspaceCwd === workspaceCwd && session.sessionId === sessionId,
  );
  let sessions: DaemonSessionSummary[];
  if (existingIndex >= 0) {
    sessions = page.sessions.map((session, index) =>
      index === existingIndex
        ? {
            ...session,
            ...(displayName ? { displayName } : {}),
            ...(metadata?.worktree ? { worktree: metadata.worktree } : {}),
            ...(metadata?.branch ? { branch: metadata.branch } : {}),
            ...(metadata?.createdAt ? { createdAt: metadata.createdAt } : {}),
            ...(metadata?.updatedAt
              ? {
                  updatedAt: metadata.updatedAt,
                  recencyAt: metadata.updatedAt,
                }
              : {}),
            ...(metadata?.hasActivePrompt !== undefined
              ? { hasActivePrompt: metadata.hasActivePrompt }
              : {}),
          }
        : session,
    );
  } else {
    const firstUnpinned = page.sessions.findIndex(
      (session) => !session.pinnedAt,
    );
    const insertAt =
      firstUnpinned === -1 ? page.sessions.length : firstUnpinned;
    sessions = [
      ...page.sessions.slice(0, insertAt),
      optimistic,
      ...page.sessions.slice(insertAt),
    ];
    if (pageSize !== undefined && sessions.length > pageSize) {
      sessions = sessions.slice(0, pageSize);
    }
  }
  return { ...page, sessions };
}
