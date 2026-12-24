/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { lstatSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { releaseArtifactSnapshot } from '@qwen-code/qwen-code-core/tools/artifact/artifact-snapshots.js';
import { SessionTranscriptChangedError } from '@qwen-code/qwen-code-core/services/session-writer-lease.js';
import {
  canMoveIdleSession,
  hasCompletedReply,
} from '../persisted-session-archive.js';
import { invalidateSessionListsAndMarkCatalog } from '../routes/session-catalog.js';
import { readCronTasks } from '@qwen-code/qwen-code-core/services/cronTasksFile.js';
import {
  sessionMoveIds,
  sessionLiveOnBridge,
} from '../server/session-archive.js';
import { createWorkspaceRuntimeSessionService } from '../workspace-runtime-storage.js';
import {
  check,
  directoryIdentity,
  PortabilityError,
  sha,
  type PortableContext,
} from './bundle.js';
import { fileVersion, type TransferFile } from './export-files.js';
import { fileDigest } from './input.js';
import { recordOperation } from './import-session.js';
import { runImportOperation, type PortabilityDeps } from './routes.js';
import { configuredLink, confirm } from './transfer-client.js';
import type { TransferRecord } from './send-transfer.js';

export interface MoveSource {
  directory: string;
  version: string;
  link: string;
  files: TransferFile[];
  phase?: 'removing' | 'removed';
}

export function linkVersion(name: string) {
  const { url, createdAt, secret } = configuredLink(name);
  return sha(JSON.stringify([url, createdAt, secret]));
}

function unchanged(same: unknown): asserts same {
  check(
    same,
    'source_changed',
    'The original session or its files changed.',
    409,
  );
}

function matches(file: TransferFile) {
  return (
    file.version &&
    fileVersion(file.file) === file.version &&
    realpathSync.native(file.file) === file.file
  );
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
  check(
    (await hasCompletedReply(path, id)) &&
      canMoveIdleSession(ctx.runtime.workspaceCwd, path, id),
    'session_busy',
    'Wait until the session has finished its last turn.',
    409,
  );
}

export async function finishMove(
  deps: PortabilityDeps,
  ctx: PortableContext,
  journal: string,
  record: TransferRecord,
): Promise<TransferRecord> {
  const move = record.move;
  if (!move || record.status !== 'confirmed') return record;
  const { runtime } = ctx;
  const { sessionId, linkName, sourceVersion } = record.item;
  const service = createWorkspaceRuntimeSessionService(runtime);
  const transcript = service.getSessionTranscriptPath(sessionId);
  const archived = join(
    service.getChatsDirForArchiveState('archived'),
    `${sessionId}.jsonl`,
  );
  const assertAccess = () => {
    ctx.assertCurrent();
    unchanged(directoryIdentity(runtime) === move.directory);
    check(
      linkVersion(linkName) === move.link,
      'target_changed',
      'Transfer link changed.',
      409,
    );
  };
  const assertSource = () => {
    assertAccess();
    unchanged(
      fileVersion(transcript) === move.version && move.files.every(matches),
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
  const prepareRemoval = async () => {
    assertAccess();
    const location =
      await service.getSessionTranscriptLocationForLifecycle(sessionId);
    if (move.phase === 'removed' || (move.phase === 'removing' && !location)) {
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
          move.files.every(matches),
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
        });
      }
      assertSource();
      return true;
    }
    return false;
  };
  const cleanup = async (remove: boolean) => {
    assertAccess();
    if (remove) {
      assertSource();
      move.phase = 'removing';
      await save();
      try {
        unchanged(
          await service.removeTransferredSession(sessionId, assertSource),
        );
      } finally {
        invalidateSessionListsAndMarkCatalog(runtime, ['active'], {
          sessionIds: [sessionId],
        });
      }
      move.phase = 'removed';
      await save();
    }

    for (const file of move.files) {
      if (file.source !== 'pending' || !file.snapshot) continue;
      const assertRemoved = () => {
        assertAccess();
        unchanged(
          !lstatSync(transcript, { throwIfNoEntry: false }) &&
            !lstatSync(archived, { throwIfNoEntry: false }) &&
            deps.workspaceRegistry.resolveLiveSessionOwner(sessionId).kind ===
              'not_found',
        );
      };
      assertRemoved();
      if (
        !matches(file) ||
        lstatSync(file.file).nlink !== 1 ||
        (await fileDigest(file.file)) !== file.digest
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
            if (lstatSync(file.file, { throwIfNoEntry: false }))
              unchanged(matches(file));
          },
        ).catch((error: unknown) => {
          // A crash can leave a snapshot with its reference already removed.
          if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
          throw error;
        });
        file.source = released ? 'released' : 'retained';
        if (!released) file.reason = 'ownership_unverified';
      }
      await save();
    }
    record.status = 'completed';
    await save();
  };
  try {
    const remove = await runImportOperation(runtime, () =>
      deps.archiveCoordinator.runExclusiveAfterShared(
        sessionId,
        prepareRemoval,
      ),
    );
    // Closing a live session and waiting for readers can take a long time.
    // Refresh the receipt outside both locks, then take the source without queuing.
    assertAccess();
    let receipt;
    try {
      receipt = await confirm(record.item);
    } catch (error) {
      if (error instanceof PortabilityError && error.code === 'target_changed')
        throw error;
      return { ...record, status: 'awaiting_confirmation' as const };
    }
    if (receipt === 'awaiting_confirmation')
      return { ...record, status: receipt };
    check(
      receipt === 'confirmed',
      'target_changed',
      'The received session changed.',
      409,
    );
    await runImportOperation(runtime, () =>
      deps.archiveCoordinator.runExclusiveMany([sessionId], () =>
        cleanup(remove),
      ),
    );
  } catch (error) {
    if (
      error instanceof SessionTranscriptChangedError ||
      (error instanceof PortabilityError && error.code === 'source_changed')
    )
      record.status = 'source_changed';
    else if (
      error instanceof PortabilityError &&
      error.code === 'target_changed'
    )
      record.status = 'target_changed';
    else return { ...record, status: 'confirmed' as const };
    await save();
  }
  return record;
}
