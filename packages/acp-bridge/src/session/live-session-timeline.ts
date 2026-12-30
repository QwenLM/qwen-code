/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  getRustPromptTimeScanMinBytes,
  hasRustPromptTimeScanHelper,
  runWithPromptTimeScanBatch,
} from '@qwen-code/qwen-code-core/services/session-prompt-time-scanner.js';
import { prefetchTranscriptPromptTime } from '@qwen-code/qwen-code-core/services/session-transcript-reader.js';
import { SessionService } from '@qwen-code/qwen-code-core/services/sessionService.js';
import { getHeadCommit } from '@qwen-code/qwen-code-core/utils/gitUtils.js';
import { readHeadCommitFast } from '@qwen-code/qwen-code-core/utils/git-head-fast.js';

export function resolvePlainSessionStartCommit(
  boundWorkspace: string,
  baseCommit: string | null | undefined,
  hasBranchOrWorktree: boolean,
  hostFs = true,
): string | undefined {
  if (baseCommit === null) return undefined;
  if (baseCommit !== undefined) return baseCommit;
  if (hasBranchOrWorktree || !hostFs) return undefined;
  const fast = readHeadCommitFast(boundWorkspace);
  return fast.resolved ? fast.commit : getHeadCommit(boundWorkspace);
}

export function resolveInitialSessionRecencyAt(
  workspaceCwd: string,
  sessionId: string,
  createdAt: string,
  runtimeBaseDir: string | undefined,
  options: {
    executionEngine: string | undefined;
    recencyAt?: string;
    freshZeroTurn?: boolean;
    lifecycleReason?: string;
    hostFs?: boolean;
  },
): string | undefined {
  if (options.executionEngine === 'managed') return undefined;
  if (options.recencyAt !== undefined) return options.recencyAt;
  if (options.freshZeroTurn) return createdAt;
  if (options.hostFs === false) return undefined;
  const service = new SessionService(workspaceCwd, { runtimeBaseDir });
  return options.lifecycleReason === undefined
    ? (service.initializeSessionRecencyAt(sessionId, createdAt) ?? createdAt)
    : service.readSessionRecencyAt(sessionId);
}

export interface PreloadedSessionTimeline {
  recencyAt?: string;
  lastUserPromptAt?: string;
}

// Speculate only on a read-only Rust scan. The normal post-restore reader
// checks the file identity and ownership before using it or writing sidecars.
export async function prefetchRestorePromptTime(
  workspaceCwd: string,
  sessionId: string,
  runtimeBaseDir: string | undefined,
  signal: AbortSignal,
) {
  if (!hasRustPromptTimeScanHelper()) return undefined;
  const service = new SessionService(workspaceCwd, { runtimeBaseDir });
  const candidate = await service.resolveColdPromptTimeScanCandidate(
    sessionId,
    'active',
    { preferCache: true, signal },
  );
  if (!candidate || candidate.size < getRustPromptTimeScanMinBytes()) {
    return undefined;
  }
  return prefetchTranscriptPromptTime(
    candidate,
    service.getPromptTimeScanLimits(),
    signal,
  );
}

export async function preloadRestoredSessionTimeline(
  workspaceCwd: string,
  sessionId: string,
  runtimeBaseDir: string | undefined,
  prefetch?: ReturnType<typeof prefetchRestorePromptTime>,
): Promise<PreloadedSessionTimeline> {
  const batch = await prefetch;
  if (batch) {
    try {
      // Unlike catalog batching, an obsolete speculative result should
      // never prevent a normal Rust scan of a newer snapshot.
      return await runWithPromptTimeScanBatch(
        { get: batch.lookup.get, wasIncluded: () => false },
        () => readRestoredTimeline(workspaceCwd, sessionId, runtimeBaseDir),
      );
    } finally {
      batch.dispose();
    }
  }
  return readRestoredTimeline(workspaceCwd, sessionId, runtimeBaseDir);
}

async function readRestoredTimeline(
  workspaceCwd: string,
  sessionId: string,
  runtimeBaseDir: string | undefined,
): Promise<PreloadedSessionTimeline> {
  const service = new SessionService(workspaceCwd, { runtimeBaseDir });
  const [recencyAt, lastUserPromptAt] = await Promise.all([
    service.getSessionRecencyAt(sessionId).catch(() => undefined),
    service
      .getLastUserPromptAt(sessionId, 'active', { preferCache: true })
      .catch(() => undefined),
  ]);
  return {
    ...(recencyAt !== undefined ? { recencyAt } : {}),
    ...(lastUserPromptAt !== undefined ? { lastUserPromptAt } : {}),
  };
}

export async function clearLiveSessionPromptTime(
  entry: { sessionId: string; workspaceCwd: string; lastUserPromptAt?: string },
  runtimeBaseDir: string | undefined,
  hostFs: boolean,
): Promise<void> {
  entry.lastUserPromptAt = undefined;
  if (!hostFs) return;
  await new SessionService(entry.workspaceCwd, { runtimeBaseDir })
    .setLastUserPromptAt(entry.sessionId, undefined)
    .catch(() => undefined);
}
