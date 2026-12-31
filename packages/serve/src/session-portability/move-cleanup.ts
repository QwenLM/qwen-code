/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { linkSync, lstatSync, renameSync, unlinkSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import {
  assertSessionPrBindingsEmpty,
  SessionTransferPrBindingsError,
  withTransferCleanup,
} from '@qwen-code/qwen-code-core/services/session-transfer-cleanup.js';
import { releaseArtifactSnapshot } from '@qwen-code/qwen-code-core/tools/artifact/artifact-snapshots.js';
import { SessionMoveError } from '@qwen-code/qwen-code-core/services/session-errors.js';
import type { SessionService } from '@qwen-code/qwen-code-core/services/sessionService.js';
import { SessionTranscriptChangedError } from '@qwen-code/qwen-code-core/services/session-writer-lease.js';
import {
  canMoveIdleSession,
  hasCompletedReply,
} from '../persisted-session-archive.js';
import { readRestartRecoveryDetails } from '../restart-recovery-scan.js';
import { invalidateSessionListsAndMarkCatalog } from '../routes/session-catalog.js';
import { SessionOrganizationService } from '@qwen-code/qwen-code-core/services/session-organization-service.js';
import { readCronTasks } from '@qwen-code/qwen-code-core/services/cronTasksFile.js';
import {
  sessionMoveIds,
  sessionLiveOnBridge,
} from '../server/session-archive.js';
import { assertReportDraftTransferable } from '../server/report-draft.js';
import { createWorkspaceRuntimeSessionService } from '../workspace-runtime-storage.js';
import {
  check,
  directoryIdentity,
  moveTitleMatches,
  PortabilityError,
  sha,
  type PortableContext,
} from './bundle.js';
import {
  fileVersion,
  matchesSnapshotForRelease,
  matchesTransferFile,
  type TransferFile,
} from './export-files.js';
import { fileDigest } from './input.js';
import { recordOperation } from './import-session.js';
import { bookmarksMatchVersion } from './portable-bookmarks.js';
import { runImportOperation, type PortabilityDeps } from './routes.js';
import { configuredLink, confirm } from './transfer-client.js';
import type { TransferRecord } from './send-transfer.js';

export interface MoveSource {
  directory: string;
  version: string;
  bookmarkVersion?: string;
  titleVersion?: string;
  link: string;
  files: TransferFile[];
  recoveryIdentity?: string;
  requiresRecoveryBundle?: true;
  phase?: 'removing' | 'staged' | 'committed' | 'removed';
}

export function linkVersion(name: string) {
  const { url, createdAt, secret } = configuredLink(name);
  return sha(JSON.stringify([url, createdAt, secret]));
}

export function assertMoveLinkVersion(name: string, expected: string) {
  let current: string | undefined;
  try {
    current = linkVersion(name);
  } catch (error) {
    if (!(error instanceof PortabilityError && error.code === 'unknown_target'))
      throw error;
  }
  check(
    current !== undefined && current === expected,
    'target_changed',
    'Transfer link changed.',
    409,
  );
}

function moveConflictStatus(error: unknown) {
  if (error instanceof SessionTranscriptChangedError) return 'source_changed';
  if (error instanceof PortabilityError) {
    if (error.code === 'source_changed') return 'source_changed';
    if (error.code === 'target_changed' || error.code === 'unknown_target')
      return 'target_changed';
  }
  return undefined;
}

function unchanged(same: unknown): asserts same {
  check(
    same,
    'source_changed',
    'The original session or its files changed.',
    409,
  );
}

function rethrowPrBindingsError(error: unknown): never {
  if (error instanceof SessionTransferPrBindingsError)
    throw new PortabilityError(
      409,
      'session_pr_bindings_unsupported',
      error.message,
    );
  throw error;
}

async function assertLocalStateCleared(
  service: SessionService,
  sessionId: string,
) {
  const organized = await new SessionOrganizationService(
    service.getProjectRoot(),
  ).hasStoredSessionOrganization(sessionId, { ignoreCleared: true });
  check(
    organized !== undefined,
    'source_changed',
    'Could not verify the source session organization.',
    409,
  );
  check(
    !organized,
    'session_organization_unsupported',
    'Clear the pin, group and color before moving this session.',
    409,
  );

  const ledgerPath = service.getPromptLedgerPath(sessionId);
  const version = fileVersion(ledgerPath);
  const recovery = await readRestartRecoveryDetails(ledgerPath, undefined, {
    requireReadable: true,
  }).catch(() => undefined);
  check(
    recovery && fileVersion(ledgerPath) === version,
    'source_changed',
    'Could not verify the source session restart recovery state.',
    409,
  );
  check(
    recovery.state.kind !== 'interrupted',
    'session_recovery_pending',
    'Resolve or dismiss the interrupted work before moving this session.',
    409,
  );
  return version;
}

export function moveRecoveryBundlePath(journal: string) {
  return join(dirname(journal), basename(journal, '.json') + '.recovery.zip');
}

function transcriptIdentity(file: string) {
  const stat = lstatSync(file, { bigint: true, throwIfNoEntry: false });
  return stat?.isFile() && stat.ino && stat.birthtimeNs > 0n
    ? [stat.dev, stat.ino, stat.birthtimeNs].join(':')
    : undefined;
}

export async function assertIndependent(
  ctx: PortableContext,
  sessionId: string,
) {
  const { runtime } = ctx;
  const service = createWorkspaceRuntimeSessionService(runtime);
  const { bridge } = runtime;
  const metadata = await service.readCreationMetadataIfReadable(
    sessionId,
    'active',
  );
  check(
    metadata &&
      !metadata.parentSessionId &&
      (await sessionMoveIds(sessionId, service, bridge)).length === 1 &&
      !(await bridge.hasSessionAttachments(sessionId)) &&
      !(await readCronTasks(service.getProjectRoot())).some(
        (task) => task.sessionId?.toLowerCase() === sessionId.toLowerCase(),
      ),
    'session_dependencies',
    'Only independent sessions can be transferred.',
    409,
  );
}

export async function assertMovable(
  ctx: PortableContext,
  id: string,
  path: string,
) {
  const service = createWorkspaceRuntimeSessionService(ctx.runtime);
  check(
    (await hasCompletedReply(path, id, service)) &&
      canMoveIdleSession(ctx.runtime.workspaceCwd, path, id),
    'session_busy',
    'Wait until the session has finished its last turn.',
    409,
  );
  await assertLocalStateCleared(service, id);
  try {
    await assertReportDraftTransferable(service, id);
  } catch (error) {
    const reason =
      error instanceof SessionMoveError ? error.reason : 'artifact_snapshot';
    throw new PortabilityError(
      409,
      `session_${reason}`,
      `Cannot transfer this session (${reason}).`,
    );
  }
  const snapshot = await service.readPersistedSessionGoal(id);
  check(
    snapshot && snapshot !== 'conflict',
    'source_changed',
    'Could not verify the source session Goal.',
    409,
  );
  check(
    !snapshot.goal || snapshot.goal.status === 'complete',
    'session_goal_unsupported',
    'Finish or clear the Goal before moving this session.',
    409,
  );
  await assertSessionPrBindingsEmpty(
    service.getPrSessionPathForArchiveState(id, 'active'),
  ).catch(rethrowPrBindingsError);
}

export async function finishMove(
  deps: PortabilityDeps,
  ctx: PortableContext,
  journal: string,
  record: TransferRecord,
): Promise<TransferRecord> {
  const move = record.move;
  if (!move) return record;
  const { runtime } = ctx;
  const { sessionId, linkName, sourceVersion } = record.item;
  const service = createWorkspaceRuntimeSessionService(runtime);
  const ledgerPath = service.getPromptLedgerPath(sessionId);
  const transcript = service.getSessionTranscriptPath(sessionId);
  const recovery = join(
    dirname(transcript),
    '.transfer-' + basename(journal, '.json') + '.jsonl',
  );
  const recoveryBundle = moveRecoveryBundlePath(journal);
  let verifiedBundleVersion: string | undefined;
  const hasRecoveryBundle = () =>
    !!verifiedBundleVersion &&
    fileVersion(recoveryBundle) === verifiedBundleVersion;
  const archived = join(
    service.getChatsDirForArchiveState('archived'),
    `${sessionId}.jsonl`,
  );
  const assertSourceWorkspace = () => {
    ctx.assertCurrent();
    unchanged(directoryIdentity(runtime) === move.directory);
  };
  const assertAccess = () => {
    assertSourceWorkspace();
    assertMoveLinkVersion(linkName, move.link);
  };
  const metadataUnchanged = (allowMissing = false) =>
    (moveTitleMatches(transcript, move.titleVersion) ||
      (allowMissing && moveTitleMatches(transcript))) &&
    (bookmarksMatchVersion(transcript, move.bookmarkVersion) ||
      (allowMissing && bookmarksMatchVersion(transcript, undefined)));
  const assertSource = () => {
    assertAccess();
    unchanged(
      fileVersion(transcript) === move.version &&
        metadataUnchanged() &&
        move.files.every(matchesTransferFile),
    );
    check(
      deps.workspaceRegistry.resolveLiveSessionOwner(sessionId).kind ===
        'not_found' &&
        !sessionLiveOnBridge(runtime.bridge, sessionId) &&
        canMoveIdleSession(runtime.workspaceCwd, transcript, sessionId),
      'session_busy',
      'The session is in use.',
      409,
    );
  };
  const save = () => recordOperation(journal, record);
  const saveMove = async (changes: Partial<MoveSource>) => {
    const updated = { ...move, ...changes };
    await recordOperation(journal, { ...record, move: updated });
    Object.assign(move, updated);
  };
  const assertSourceAbsent = () => {
    assertSourceWorkspace();
    unchanged(
      !lstatSync(transcript, { throwIfNoEntry: false }) &&
        !lstatSync(archived, { throwIfNoEntry: false }) &&
        deps.workspaceRegistry.resolveLiveSessionOwner(sessionId).kind ===
          'not_found',
    );
  };
  const assertTarget = async () => {
    assertAccess();
    const receipt = await confirm(record.item, 'move');
    if (receipt === 'awaiting_confirmation')
      throw new PortabilityError(
        502,
        'target_unavailable',
        'The destination did not confirm the move.',
      );
    check(
      receipt === 'confirmed',
      'target_changed',
      'The received session changed.',
      409,
    );
    assertAccess();
  };
  const restoreSource = async (
    assertOwned: () => void,
    syncDirectory: () => Promise<void>,
  ) => {
    const staged = lstatSync(recovery, { throwIfNoEntry: false });
    const original = staged ? recovery : transcript;
    const version = fileVersion(original);
    unchanged(
      version &&
        transcriptIdentity(original) === move.recoveryIdentity &&
        (await fileDigest(original)) === sourceVersion &&
        fileVersion(original) === version &&
        !lstatSync(archived, { throwIfNoEntry: false }),
    );
    assertSourceWorkspace();
    assertOwned();
    if (staged) {
      if (transcriptIdentity(transcript) !== move.recoveryIdentity) {
        assertSourceAbsent();
        try {
          linkSync(recovery, transcript);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'EEXIST')
            throw new SessionTranscriptChangedError();
          throw error;
        }
      }
      await syncDirectory();
      unchanged(
        transcriptIdentity(transcript) === move.recoveryIdentity &&
          transcriptIdentity(recovery) === move.recoveryIdentity,
      );
      unlinkSync(recovery);
      await syncDirectory();
    }
    unchanged(transcriptIdentity(transcript) === move.recoveryIdentity);
    await saveMove({
      phase: undefined,
      recoveryIdentity: undefined,
      version: fileVersion(transcript)!,
    });
  };
  const discardRecovery = async (
    assertOwned: () => void,
    syncDirectory: () => Promise<void>,
  ) => {
    if (!hasRecoveryBundle() || !lstatSync(recovery, { throwIfNoEntry: false }))
      return;
    const version = fileVersion(recovery);
    unchanged(
      version &&
        transcriptIdentity(recovery) === move.recoveryIdentity &&
        (await fileDigest(recovery)) === sourceVersion &&
        fileVersion(recovery) === version,
    );
    assertOwned();
    assertSourceAbsent();
    if (hasRecoveryBundle()) {
      unlinkSync(recovery);
      await syncDirectory();
    }
  };
  const prepareRemoval = async () => {
    assertAccess();
    const location =
      await service.getSessionTranscriptLocationForLifecycle(sessionId);
    if (
      move.phase === 'removed' ||
      move.phase === 'committed' ||
      (move.phase === 'removing' && !location)
    ) {
      // A crash after unlink must never apply the operation to a replacement session.
      unchanged(!location);
      if (move.phase === 'removing') {
        for (const file of move.files)
          if (file.source === 'pending') {
            file.source = 'retained';
            file.reason = 'cleanup_unconfirmed';
          }
      }
    } else {
      unchanged(
        location === 'active' && fileVersion(transcript) === move.version,
      );
      await assertMovable(ctx, sessionId, transcript);
      await assertIndependent(ctx, sessionId);
      await service.assertSessionMoveSupported(sessionId, service);
      unchanged(
        (await fileDigest(transcript)) === sourceVersion &&
          move.files.every(matchesTransferFile),
      );
      for (const file of move.files)
        unchanged((await fileDigest(file.file)) === file.digest);
      const owner = deps.workspaceRegistry.resolveLiveSessionOwner(sessionId);
      check(
        owner.kind === 'not_found' ||
          (owner.kind === 'found' && owner.runtime === runtime),
        'session_busy',
        'Session owner changed.',
        409,
      );
      assertAccess();
      if (sessionLiveOnBridge(runtime.bridge, sessionId)) {
        await runtime.bridge.closeSession(sessionId, undefined, {
          requireAgentClose: true,
          requireIdle: true,
          skipTitleReanchor: true,
        });
      }
      assertSource();
      return true;
    }
    return false;
  };
  const cleanup = async (remove: boolean) => {
    assertAccess();
    const bundleVersion = fileVersion(recoveryBundle);
    if (
      bundleVersion &&
      (await fileDigest(recoveryBundle)) === record.item.digest
    )
      verifiedBundleVersion = bundleVersion;
    const resume = move.phase === 'committed';
    if (remove || resume) {
      let ledgerVersion: string | undefined;
      if (remove) {
        assertSource();
        unchanged(
          !(move.requiresRecoveryBundle || move.bookmarkVersion) ||
            hasRecoveryBundle(),
        );
        const recoveryIdentity = transcriptIdentity(transcript);
        unchanged(recoveryIdentity);
        await saveMove({ phase: 'staged', recoveryIdentity });
      }
      try {
        unchanged(
          await service.removeTransferredSession(
            sessionId,
            resume ? assertSourceAbsent : assertSource,
            {
              resume,
              assertMetadataUnchanged: () => {
                assertAccess();
                assertSourceAbsent();
                // A prior attempt may have removed only some of the sidecars.
                unchanged(
                  metadataUnchanged(resume) &&
                    fileVersion(ledgerPath) === ledgerVersion,
                );
              },
              commit: async (assertOwned, syncDirectory, saveUsage) => {
                if (!resume) {
                  unchanged(!lstatSync(recovery, { throwIfNoEntry: false }));
                  renameSync(transcript, recovery);
                  const version = fileVersion(recovery);
                  try {
                    await syncDirectory();
                    await assertTarget();
                    ledgerVersion = await assertLocalStateCleared(
                      service,
                      sessionId,
                    );
                    assertOwned();
                    assertSourceAbsent();
                    unchanged(
                      version &&
                        fileVersion(recovery) === version &&
                        metadataUnchanged() &&
                        move.files.every(matchesTransferFile) &&
                        (!(
                          move.requiresRecoveryBundle || move.bookmarkVersion
                        ) ||
                          hasRecoveryBundle()),
                    );
                    saveUsage();
                    await saveMove({ phase: 'committed' });
                  } catch (error) {
                    await restoreSource(assertOwned, syncDirectory);
                    throw error;
                  }
                } else {
                  unchanged(metadataUnchanged(true));
                  ledgerVersion = await assertLocalStateCleared(
                    service,
                    sessionId,
                  );
                }
                await discardRecovery(assertOwned, syncDirectory);
              },
            },
          ),
        );
      } finally {
        invalidateSessionListsAndMarkCatalog(runtime, ['active'], {
          sessionIds: [sessionId],
        });
      }
      await saveMove({ phase: 'removed', recoveryIdentity: undefined });
    }

    const assertRemoved = () => {
      assertAccess();
      assertSourceAbsent();
    };
    for (const file of move.files) {
      if (file.source !== 'pending' || !file.snapshot) continue;
      assertRemoved();
      if (!hasRecoveryBundle()) {
        file.source = 'retained';
        file.reason = 'recovery_bundle_unavailable';
      } else if (
        !matchesSnapshotForRelease(file) ||
        (lstatSync(file.file, { throwIfNoEntry: false }) &&
          (await fileDigest(file.file)) !== file.digest)
      ) {
        file.source = 'retained';
        file.reason = 'file_changed';
      } else {
        const released = await releaseArtifactSnapshot(
          file.snapshot,
          runtime.sessionRuntimeBaseDir,
          sessionId,
          undefined,
          () => {
            assertRemoved();
            unchanged(hasRecoveryBundle() && matchesSnapshotForRelease(file));
          },
          {
            started: file.releaseStarted === true,
            markStarted: async () => {
              file.releaseStarted = true;
              await save();
            },
          },
        );
        file.source = released ? 'released' : 'retained';
        if (!released) file.reason = 'ownership_unverified';
      }
      await save();
    }
    await recordOperation(journal, { ...record, status: 'completed' });
    record.status = 'completed';
  };
  const hasParkedCommit = () =>
    move.phase === 'committed' &&
    lstatSync(recovery, { throwIfNoEntry: false });
  const restoreOnRetry = () =>
    runImportOperation(runtime, () =>
      deps.archiveCoordinator.runExclusiveMany([sessionId], () =>
        withTransferCleanup(
          service,
          runtime.sessionRuntimeBaseDir,
          sessionId,
          assertSourceWorkspace,
          async (options, parent) => {
            if (move.phase === 'committed') {
              // A later retry can finish restoring after either name changes.
              options.assertCanMutate?.();
              await saveMove({ phase: 'staged' });
            }
            await restoreSource(
              () => options.assertCanMutate?.(),
              () =>
                service.confirmSessionTranscriptDeletionForLifecycle(
                  'active',
                  parent,
                ),
            );
            invalidateSessionListsAndMarkCatalog(runtime, ['active'], {
              sessionIds: [sessionId],
            });
            return true;
          },
          { allowMissing: true },
        ),
      ),
    );
  try {
    if (
      move.phase === 'staged' ||
      ((record.status === 'target_changed' ||
        record.status === 'source_changed') &&
        hasParkedCommit())
    ) {
      await restoreOnRetry();
    }
    if (record.status !== 'confirmed') return record;
    try {
      // A new reader between close and cleanup can leave both copies behind.
      await runImportOperation(runtime, () =>
        deps.archiveCoordinator.runExclusiveAfterShared(sessionId, async () => {
          const remove = await prepareRemoval();
          await assertTarget();
          await cleanup(remove);
        }),
      );
    } catch (error) {
      const status = moveConflictStatus(error);
      if (!status || !hasParkedCommit()) throw error;
      record.status = status;
      await save();
      await restoreOnRetry();
    }
  } catch (error) {
    if (error instanceof SessionTransferPrBindingsError)
      rethrowPrBindingsError(error);
    if (
      error instanceof SessionMoveError &&
      error.reason === 'artifact_snapshot'
    )
      throw new PortabilityError(
        409,
        'session_artifact_snapshot',
        'Cannot transfer this session (artifact_snapshot).',
      );
    const status = moveConflictStatus(error);
    if (status) record.status = status;
    else if (error instanceof PortabilityError && error.status >= 500)
      return { ...record, status: 'awaiting_confirmation' as const };
    else if (
      error instanceof PortabilityError &&
      (error.code === 'session_goal_unsupported' ||
        error.code === 'session_pr_bindings_unsupported' ||
        error.code === 'session_organization_unsupported' ||
        error.code === 'session_recovery_pending' ||
        error.code === 'session_artifact_snapshot')
    )
      throw error;
    else return record;
    await save();
  }
  return record;
}
