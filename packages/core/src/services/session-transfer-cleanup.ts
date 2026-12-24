/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import { Storage } from '../config/storage.js';
import { withHistoryMaintenance } from './history-ownership.js';
import { acquireSessionArchiveWriteLock } from './session-archive-write-fence.js';
import { SESSION_FILE_PATTERN } from './session-cursor-utils.js';
import { SessionTranscriptChangedError } from './session-writer-lease.js';
import type {
  RemoveSessionOptions,
  SessionService,
  SessionTranscriptParentIdentity,
} from './sessionService.js';

export async function withTransferCleanup(
  service: SessionService,
  root: string,
  sessionId: string,
  assertCurrent: () => void,
  remove: (
    options: RemoveSessionOptions,
    parent: SessionTranscriptParentIdentity,
  ) => Promise<boolean>,
  { allowMissing = false } = {},
) {
  if (!SESSION_FILE_PATTERN.test(`${sessionId}.jsonl`)) return false;
  const file = service.getSessionTranscriptPath(sessionId);
  if (!allowMissing && !fs.lstatSync(file, { throwIfNoEntry: false }))
    return false;
  return withHistoryMaintenance(
    root,
    service.getProjectRoot(),
    async (assertExclusive) => {
      // A legacy append must wait for the outcome, not observe a transient
      // writer lease and permanently stop recording.
      const lock = await acquireSessionArchiveWriteLock(file);
      try {
        assertExclusive();
        assertCurrent();
        const lease = await service.acquireSessionWriterLease(sessionId, {
          processKind: 'daemon',
          reclaimPolicy: 'local',
        });
        try {
          const assertLocks = () => {
            lock.assertHeld();
            lease.assertCleanupOwned();
          };
          const parent =
            await service.getSessionTranscriptParentIdentityForLifecycle(
              'active',
            );
          return await Storage.runWithResolvedRuntimeBaseDir(root, () =>
            remove(
              {
                assertStorageUnchanged: () => lease.assertOwnedAndUnchanged(),
                assertCanMutate: () => {
                  assertLocks();
                  assertCurrent();
                  assertExclusive();
                },
                assertCleanupOwned: () => {
                  assertLocks();
                  if (fs.lstatSync(file, { throwIfNoEntry: false }))
                    throw new SessionTranscriptChangedError();
                },
              },
              parent,
            ),
          );
        } finally {
          await lease.release();
        }
      } finally {
        await lock.release();
      }
    },
    { transcript: file },
  );
}
