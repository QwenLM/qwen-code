/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useRef } from 'react';
import type { DaemonSessionSummary } from '@qwen-code/sdk/daemon';
import type { DaemonConnectionState } from '../daemon/session/types.js';
import type { OptimisticCreatedSessionInput } from '../session-catalog/session-catalog-optimistic.js';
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
  controller: {
    sessionCreated: (
      workspaceCwd: string,
      sessionId: string,
      metadata?: OptimisticCreatedSessionInput,
    ) => void;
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
  const metadata: OptimisticCreatedSessionInput = {
    ...(seedDisplayName ? { displayName: seedDisplayName } : {}),
    ...(seedWorktree ? { worktree: seedWorktree } : {}),
    ...(seedBranch ? { branch: seedBranch } : {}),
    ...(seedCreatedAt ? { createdAt: seedCreatedAt } : {}),
  };
  if (Object.keys(metadata).length > 0) {
    controller.sessionCreated(workspaceCwd, sessionId, metadata);
  } else {
    controller.sessionCreated(workspaceCwd, sessionId);
  }
}
