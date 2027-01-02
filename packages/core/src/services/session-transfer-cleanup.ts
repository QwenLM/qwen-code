/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import path from 'node:path';
import { Storage } from '../config/storage.js';
import { withHistoryMaintenance } from './history-ownership.js';
import {
  acquireSessionArchiveWriteLock,
  advanceSessionArchiveGeneration,
} from './session-archive-write-fence.js';
import { SESSION_FILE_PATTERN } from './session-cursor-utils.js';
import { cleanupTransferredSessionFiles } from './session-delete-cleanup.js';
import { SessionMoveError } from './session-errors.js';
import {
  readSessionPrsDetailed,
  withSessionPrSidecarLock,
} from './session-pr-service.js';
import {
  hasReportDraftState,
  lockDraftForCleanup,
  reportDraftPathIfAddressable,
} from './session-report-storage.js';
import { SessionTranscriptChangedError } from './session-writer-lease.js';
import type {
  RemoveSessionOptions,
  SessionService,
  SessionTranscriptParentIdentity,
} from './sessionService.js';

export interface TransferTranscriptRemoval {
  commit?: (
    assertSourceAbsent: () => void,
    syncSourceDirectory: () => Promise<void>,
    saveUsage: () => void,
  ) => Promise<void>;
  assertMetadataUnchanged?: () => void;
  resume?: boolean;
}

export class SessionTransferPrBindingsError extends Error {}

export async function assertSessionPrBindingsEmpty(file: string) {
  const bindings = await readSessionPrsDetailed(file);
  if (bindings.status === 'invalid')
    throw new SessionTransferPrBindingsError(
      'Could not verify the source session PR bindings.',
    );
  if (bindings.status === 'ok' && bindings.prs.length)
    throw new SessionTransferPrBindingsError(
      'Remove the PR bindings before moving this session.',
    );
}

export function runTransferredSessionRemoval(params: {
  service: SessionService;
  storage: Storage;
  sessionId: string;
  assertCurrent: () => void;
  transfer: TransferTranscriptRemoval;
  remove: (
    options: RemoveSessionOptions,
    location: 'active',
    parent: SessionTranscriptParentIdentity,
    transfer: TransferTranscriptRemoval,
  ) => Promise<boolean>;
}): Promise<boolean> {
  const { service, storage, sessionId, assertCurrent, transfer, remove } =
    params;
  const prFile = service.getPrSessionPathForArchiveState(sessionId, 'active');
  return withTransferCleanup(
    service,
    storage.getRuntimeBaseDir(),
    sessionId,
    assertCurrent,
    (options, parent) =>
      withSessionPrSidecarLock(prFile, async () => {
        await assertSessionPrBindingsEmpty(prFile);
        if (transfer.resume) {
          options.assertCanMutate?.();
          options.assertCleanupOwned?.();
          await transfer.commit?.(
            () => options.assertCleanupOwned?.(),
            () =>
              service.confirmSessionTranscriptDeletionForLifecycle(
                'active',
                parent,
              ),
            () => {},
          );
        } else {
          const draft = reportDraftPathIfAddressable(
            path.dirname(service.getChatsDirForArchiveState('active')),
            sessionId,
          );
          if (!draft) {
            if (!(await remove(options, 'active', parent, transfer)))
              return false;
          } else {
            const lock = await lockDraftForCleanup(draft);
            try {
              lock.assertHeld();
              if (hasReportDraftState(draft))
                throw new SessionMoveError(sessionId, 'artifact_snapshot');
              if (
                !(await remove(
                  {
                    ...options,
                    assertCanMutate: () => {
                      options.assertCanMutate?.();
                      lock.assertHeld();
                    },
                  },
                  'active',
                  parent,
                  transfer,
                ))
              )
                return false;
            } finally {
              await lock.release();
            }
          }
        }
        transfer.assertMetadataUnchanged?.();
        cleanupTransferredSessionFiles(
          sessionId,
          service.getChatsDirForArchiveState('active'),
          storage.getRuntimeStatusPath(sessionId),
          options.assertCleanupOwned ?? options.assertCanMutate,
        );
        return true;
      }),
    { allowMissing: transfer.resume },
  );
}

export function removeTransferredTranscript(
  file: string,
  transfer: TransferTranscriptRemoval,
  options: RemoveSessionOptions,
  syncSourceDirectory: () => Promise<void>,
  saveUsage: () => void,
): Promise<void> | undefined {
  advanceSessionArchiveGeneration(file);
  if (transfer.commit)
    return transfer.commit(
      () => options.assertCleanupOwned?.(),
      syncSourceDirectory,
      saveUsage,
    );
  fs.unlinkSync(file);
  return undefined;
}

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
