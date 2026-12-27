/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import {
  acquireSessionArchiveWriteLock,
  advanceSessionArchiveGeneration,
  assertSessionArchiveGeneration,
  type SessionArchiveReadIdentity,
} from './session-archive-write-fence.js';
import {
  hasSessionWriterFence,
  SessionWriterConflictError,
  type SessionWriterLease,
} from './session-writer-lease.js';

export interface LegacyArchiveGeneration {
  filePath: string;
  value?: string;
  readIdentity?: SessionArchiveReadIdentity;
}

export async function assertLegacyHistoryCurrent(
  runtimeBaseDir: string,
  sessionId: string,
  filePath: string,
  generation: LegacyArchiveGeneration | undefined,
): Promise<void> {
  if (await hasSessionWriterFence(runtimeBaseDir, sessionId)) {
    throw new SessionWriterConflictError();
  }
  assertSessionArchiveGeneration(
    filePath,
    generation?.value,
    generation?.readIdentity,
  );
}

export async function replaceTranscriptAfterDeletion(
  lease: SessionWriterLease,
  text: string,
  updated: string,
): Promise<void> {
  // A recorder that already appended may still reference a deleted
  // parent after we release the lease. Revoke its generation first.
  const lock = await acquireSessionArchiveWriteLock(lease.transcriptPath);
  try {
    lock.assertHeld();
    advanceSessionArchiveGeneration(lease.transcriptPath);
    await lease.replaceTranscript(
      updated,
      createHash('sha256').update(text).digest('hex'),
    );
  } finally {
    await lock.release();
  }
}
