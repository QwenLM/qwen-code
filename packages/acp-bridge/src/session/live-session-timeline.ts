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
): Promise<void> {
  entry.lastUserPromptAt = undefined;
  await new SessionService(entry.workspaceCwd, { runtimeBaseDir })
    .setLastUserPromptAt(entry.sessionId, undefined)
    .catch(() => undefined);
}
