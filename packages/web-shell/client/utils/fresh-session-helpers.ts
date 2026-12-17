/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useRef } from 'react';
import type { DaemonClient, DaemonSessionSummary } from '@qwen-code/sdk/daemon';
import type { DaemonConnectionState } from '../daemon/session/types.js';
import { getSessionCatalogStore } from '../session-catalog/session-catalog-store';
export { fetchSessionStatsDeduped } from '../daemon/session/in-flight-dedup.js';

export function useFreshAttachmentSkip(
  logicalSessionKey: string | undefined,
  attachmentRefreshNonce: number,
  freshEmptySession: boolean | undefined,
  attachmentActivityKey: string,
): boolean {
  const baselineRef = useRef<{
    sessionKey: string | undefined;
    nonce: number;
  } | null>(null);
  if (baselineRef.current?.sessionKey !== logicalSessionKey) {
    baselineRef.current = {
      sessionKey: logicalSessionKey,
      nonce: attachmentRefreshNonce,
    };
  }
  return (
    freshEmptySession === true &&
    attachmentRefreshNonce === baselineRef.current?.nonce &&
    !attachmentActivityKey
  );
}

export function showFreshComposerUsage(
  connection: Pick<DaemonConnectionState, 'freshEmptySession' | 'tokenCount'>,
): boolean {
  return !connection.freshEmptySession || (connection.tokenCount ?? 0) > 0;
}

export interface SeedCreatedSessionOptions {
  pendingManualTitle?: { displayName: string };
  initialTitle?: string;
  detachedSession?: {
    session?: Partial<
      Pick<
        DaemonSessionSummary,
        'displayName' | 'worktree' | 'branch' | 'createdAt'
      >
    >;
  };
  createdSession?: Partial<Pick<DaemonSessionSummary, 'worktree' | 'branch'>>;
}

export function recordCreatedSessionInCatalog(
  client: DaemonClient,
  controller: {
    sessionCreated: (workspaceCwd: string, sessionId: string) => void;
  },
  workspaceCwd: string,
  sessionId: string,
  options: SeedCreatedSessionOptions,
): void {
  const { pendingManualTitle, initialTitle, detachedSession, createdSession } =
    options;
  const seedDisplayName =
    pendingManualTitle?.displayName ??
    detachedSession?.session?.displayName ??
    initialTitle;
  const seedWorktree =
    createdSession?.worktree ?? detachedSession?.session?.worktree;
  const seedBranch = createdSession?.branch ?? detachedSession?.session?.branch;
  const seedCreatedAt = detachedSession?.session?.createdAt;
  if (seedDisplayName || seedWorktree || seedBranch || seedCreatedAt) {
    try {
      getSessionCatalogStore(client).insertCreatedSession(
        workspaceCwd,
        sessionId,
        {
          displayName: seedDisplayName,
          worktree: seedWorktree,
          branch: seedBranch,
          createdAt: seedCreatedAt,
        },
      );
    } catch {
      // Best-effort optimistic seed; sessionCreated still reconciles.
    }
  }
  controller.sessionCreated(workspaceCwd, sessionId);
}
