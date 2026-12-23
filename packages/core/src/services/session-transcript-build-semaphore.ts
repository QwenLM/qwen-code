/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  startPromptTimeScanBatch,
  type PrefetchedPromptTimeIdentity,
  type PromptTimeScanLimits,
} from './session-prompt-time-scanner.js';

const DEFAULT_MAX_CONCURRENT_TRANSCRIPT_BUILDS = 2;

let maxConcurrentTranscriptBuildsForTest: number | undefined;

class TranscriptBuildSemaphore {
  private active = 0;
  private readonly waiters: Array<{
    resolve: (release: () => void) => void;
    reject: (error: unknown) => void;
    signal?: AbortSignal;
    onAbort?: () => void;
  }> = [];

  private limit(): number {
    return (
      maxConcurrentTranscriptBuildsForTest ??
      DEFAULT_MAX_CONCURRENT_TRANSCRIPT_BUILDS
    );
  }

  acquire(signal?: AbortSignal): Promise<() => void> {
    signal?.throwIfAborted();
    if (this.active < this.limit()) {
      this.active += 1;
      return Promise.resolve(this.makeRelease());
    }
    return new Promise<() => void>((resolve, reject) => {
      const waiter: (typeof this.waiters)[number] = {
        resolve,
        reject,
        signal,
      };
      if (signal) {
        const onAbort = () => {
          const index = this.waiters.indexOf(waiter);
          if (index >= 0) this.waiters.splice(index, 1);
          reject(signal.reason);
        };
        waiter.onAbort = onAbort;
        signal.addEventListener('abort', onAbort, { once: true });
      }
      this.waiters.push(waiter);
    });
  }

  stats(): { active: number; queued: number } {
    return { active: this.active, queued: this.waiters.length };
  }

  private makeRelease(): () => void {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.active = Math.max(0, this.active - 1);
      this.drain();
    };
  }

  private drain(): void {
    while (this.active < this.limit() && this.waiters.length > 0) {
      const next = this.waiters.shift()!;
      if (next.signal && next.onAbort) {
        next.signal.removeEventListener('abort', next.onAbort);
      }
      if (next.signal?.aborted) {
        next.reject(next.signal.reason);
        continue;
      }
      this.active += 1;
      next.resolve(this.makeRelease());
    }
  }
}

export const transcriptBuildSemaphore = new TranscriptBuildSemaphore();

// A speculative scan must neither queue ahead of a foreground request nor
// consume the last permit. Release its slot when scanning ends, not on attach.
export async function prefetchTranscriptPromptTime(
  candidate: PrefetchedPromptTimeIdentity,
  limits: PromptTimeScanLimits,
  signal: AbortSignal,
) {
  if (transcriptBuildSemaphore.stats().active > 0) return undefined;
  const release = await transcriptBuildSemaphore.acquire(signal);
  try {
    const batch = startPromptTimeScanBatch([candidate], { ...limits, signal });
    if (!batch) return undefined;
    await batch.settled;
    return batch;
  } finally {
    release();
  }
}

export function setSessionTranscriptMaxConcurrentBuildsForTest(
  maxConcurrent: number | undefined,
): void {
  maxConcurrentTranscriptBuildsForTest = maxConcurrent;
}

export function getSessionTranscriptBuildSemaphoreStatsForTest(): {
  active: number;
  queued: number;
} {
  return transcriptBuildSemaphore.stats();
}
