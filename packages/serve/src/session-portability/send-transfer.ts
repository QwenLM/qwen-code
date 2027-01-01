/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createWriteStream, lstatSync } from 'node:fs';
import { link, open, stat } from 'node:fs/promises';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import {
  createWorkspaceRuntimeSessionService,
  runWithWorkspaceRuntimeStorage,
} from '../workspace-runtime-storage.js';
import {
  check,
  directoryIdentity,
  PortabilityError,
  prepareSessionBundle,
  sessionIdSchema,
  sha,
  type PortableContext,
} from './bundle.js';
import {
  operationsDir,
  readOperation,
  recordOperation,
  withOperation,
} from './import-session.js';
import {
  assertIndependent,
  assertMovable,
  assertMoveLinkVersion,
  finishMove,
  linkVersion,
  moveRecoveryBundlePath,
  type MoveSource,
} from './move-cleanup.js';
import { fileVersion, fileVersionFromStat } from './export-files.js';
import { fileDigest, operationKey, withStaging } from './input.js';
import { portableContext, type PortabilityDeps } from './routes.js';
import {
  confirm,
  destinationReportStateConflict,
  preflight,
  upload,
  type TransferSnapshot,
  type TransferInput,
  type TransferPurpose,
} from './transfer-client.js';

type Status =
  | 'awaiting_confirmation'
  | 'confirmed'
  | 'target_changed'
  | 'failed'
  | 'source_changed'
  | 'completed';

export interface TransferRecord {
  move?: MoveSource;
  item: TransferSnapshot;
  status: Status;
}

function journalPath(ctx: PortableContext, operationId: string) {
  return path.join(
    operationsDir(ctx.runtime),
    sha('send\0' + operationKey.parse(operationId)) + '.json',
  );
}

function sameRequest(a: TransferInput, b: TransferInput) {
  return (
    a.sessionId === b.sessionId &&
    a.sourceWorkspaceId === b.sourceWorkspaceId &&
    a.linkName === b.linkName &&
    a.receiverId === b.receiverId &&
    a.workspaceId === b.workspaceId &&
    a.includeArtifacts === b.includeArtifacts
  );
}

async function prepare(
  ctx: PortableContext,
  input: TransferInput,
  stage: string,
  file: string,
  exportedAt: string,
  move: boolean,
): Promise<TransferRecord> {
  const { sessionId, includeArtifacts } = input;
  await assertIndependent(ctx, sessionId);
  const { runtime } = ctx;
  const transcript =
    createWorkspaceRuntimeSessionService(runtime).getSessionTranscriptPath(
      sessionId,
    );
  const original = move
    ? lstatSync(transcript, { bigint: true, throwIfNoEntry: false })
    : undefined;
  const directory = move && directoryIdentity(runtime);
  if (move) {
    check(
      fileVersionFromStat(original) && directory,
      'source_changed',
      'Could not verify source storage.',
      409,
    );
  }
  const {
    stream,
    artifacts,
    origins,
    sourceVersion,
    bookmarkVersion,
    titleVersion,
    transcriptStat,
    assertUnchanged,
  } = await prepareSessionBundle(
    ctx,
    sessionId,
    includeArtifacts ? stage : undefined,
    new Date(exportedAt),
    move,
    move ? () => assertMovable(ctx, sessionId, transcript) : undefined,
  );
  await pipeline(
    stream,
    createWriteStream(file, { flags: 'wx', mode: 0o600, flush: move }),
  );
  const sizeBytes = (await stat(file)).size;
  const digest = await fileDigest(file);
  await assertUnchanged();
  let source: MoveSource | undefined;
  if (move) {
    const version = fileVersionFromStat(transcriptStat);
    check(
      directory &&
        original &&
        original.dev === transcriptStat.dev &&
        original.ino === transcriptStat.ino &&
        original.birthtimeNs === transcriptStat.birthtimeNs &&
        version &&
        directory === directoryIdentity(runtime) &&
        version === fileVersion(transcript) &&
        origins.every((f) => f.version),
      'source_changed',
      'Source storage changed during packaging.',
      409,
    );
    source = {
      directory,
      version,
      bookmarkVersion,
      titleVersion,
      link: linkVersion(input.linkName),
      files: origins,
      requiresRecoveryBundle: true,
    };
  }
  return {
    status: 'awaiting_confirmation',
    move: source,
    item: {
      ...input,
      exportedAt,
      sourceVersion: sourceVersion!,
      sizeBytes,
      digest,
      artifacts: artifacts.map(({ artifactId, status }) => ({
        artifactId,
        status: status === 'included' ? 'restored' : status,
      })),
    },
  };
}

async function keepRecoveryBundle(
  file: string,
  journal: string,
  digest: string,
) {
  const recovery = moveRecoveryBundlePath(journal);
  try {
    await link(file, recovery);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    check(
      fileVersion(recovery) && (await fileDigest(recovery)) === digest,
      'source_changed',
      'The saved recovery bundle differs from the transfer.',
      409,
    );
  }
  if (process.platform !== 'win32') {
    const directory = await open(path.dirname(recovery), 'r');
    try {
      await directory.sync();
    } finally {
      await directory.close();
    }
  }
}

async function query(
  ctx: PortableContext,
  journal: string,
  record: TransferRecord,
) {
  if (
    record.status === 'target_changed' ||
    record.status === 'source_changed' ||
    record.status === 'completed'
  )
    return record;
  let status: Status | 'missing';
  try {
    const { item, move } = record;
    if (move) assertMoveLinkVersion(item.linkName, move.link);
    const confirmation = await confirm(item, move ? 'move' : 'copy');
    if (move) assertMoveLinkVersion(item.linkName, move.link);
    if (confirmation === 'report_state_conflict') {
      if (record.status !== 'confirmed' && !move?.phase)
        throw destinationReportStateConflict();
      status = 'target_changed';
    } else {
      status = confirmation;
    }
  } catch (error) {
    if (
      error instanceof PortabilityError &&
      error.code === 'session_artifact_snapshot'
    )
      throw error;
    if (
      error instanceof PortabilityError &&
      (error.code === 'target_changed' ||
        (record.move && error.code === 'unknown_target'))
    )
      status = 'target_changed';
    else return { ...record, status: 'awaiting_confirmation' as const };
  }
  ctx.assertCurrent();
  if (
    (status === 'failed' || status === 'missing') &&
    (record.status === 'confirmed' || record.move?.phase)
  )
    status = 'target_changed';
  if (status === 'missing') return undefined;
  if (status !== record.status) {
    await recordOperation(journal, { ...record, status });
  }
  return { ...record, status };
}

export async function getTransferStatus(
  deps: PortabilityDeps,
  sourceWorkspaceId: string,
  operationId: string,
  purpose?: 'move',
) {
  const ctx = portableContext(deps, sourceWorkspaceId);
  const journal = journalPath(ctx, operationId);
  const read = async (busy = false) => {
    const record = await readOperation<TransferRecord>(journal);
    ctx.assertCurrent();
    if (busy && !record)
      throw new PortabilityError(
        409,
        'operation_in_progress',
        'Transfer is starting.',
      );
    check(
      record &&
        (!purpose || record.move) &&
        record.item.sourceWorkspaceId === sourceWorkspaceId,
      'operation_not_found',
      'Unknown transfer.',
      404,
    );
    return record;
  };
  return withOperation(
    journal,
    async () => {
      const record = await read();
      return (await query(ctx, journal, record)) ?? record;
    },
    async () => ({
      ...(await read(true)),
      status: 'awaiting_confirmation' as const,
    }),
  );
}

// Only an explicit move may authorize cleanup. Older send journals remain copy-only.
export async function sendTransfer(
  deps: PortabilityDeps,
  input: TransferInput,
  purpose: TransferPurpose = 'copy',
) {
  const { sessionId, sourceWorkspaceId, sourceGeneration, operationId } = input;
  sessionIdSchema.parse(sessionId);
  const ctx = portableContext(deps, sourceWorkspaceId, sourceGeneration);
  const journal = journalPath(ctx, operationId);
  const move = purpose === 'move';
  const finish = (record: TransferRecord) =>
    finishMove(deps, ctx, journal, record);
  const run = async () => {
    const previous = await readOperation<TransferRecord>(journal);
    if (previous) {
      check(
        sameRequest(input, previous.item) && Boolean(previous.move) === move,
        'operation_conflict',
        'The transfer selection changed.',
        409,
      );
      const result = await query(ctx, journal, previous).catch(
        (error: unknown) => {
          if (
            !(error instanceof PortabilityError) ||
            error.code !== 'session_artifact_snapshot'
          )
            throw error;
        },
      );
      if (result && result.status !== 'failed') return finish(result);
      check(
        previous.item.targetIdentity ||
          previous.item.workspaceGeneration === input.workspaceGeneration,
        'target_changed',
        'The original destination is no longer selected.',
        409,
      );
    }
    return withStaging(operationsDir(ctx.runtime), async (stage) => {
      const file = path.join(stage, 'session.zip');
      const exportedAt = previous?.item.exportedAt ?? new Date().toISOString();
      const record = await deps.archiveCoordinator.runExclusiveAfterShared(
        sessionId,
        () =>
          runWithWorkspaceRuntimeStorage(ctx.runtime, () =>
            prepare(ctx, input, stage, file, exportedAt, move),
          ),
      );
      const { item } = record;
      check(
        !previous ||
          (item.sourceVersion === previous.item.sourceVersion &&
            item.digest === previous.item.digest &&
            previous.move?.directory === record.move?.directory &&
            previous.move?.version === record.move?.version &&
            previous.move?.bookmarkVersion === record.move?.bookmarkVersion &&
            previous.move?.titleVersion === record.move?.titleVersion &&
            previous.move?.link === record.move?.link &&
            previous.move?.files.every(
              (f, i) => f.version === record.move?.files[i]?.version,
            ) !== false),
        'source_changed',
        'The source changed. Start a new transfer.',
        409,
      );
      const { link, targetIdentity } = await preflight(item, purpose);
      ctx.assertCurrent();
      check(
        !previous?.item.targetIdentity ||
          previous.item.targetIdentity === targetIdentity,
        'target_changed',
        'The destination workspace or its session storage changed.',
        409,
      );
      item.targetIdentity = targetIdentity;
      if (record.move) assertMoveLinkVersion(item.linkName, record.move.link);
      await recordOperation(journal, record);
      // The target can disappear while a successful receipt is in transit.
      if (record.move) await keepRecoveryBundle(file, journal, item.digest);
      ctx.assertCurrent();
      try {
        await upload(item, file, link);
      } catch (error) {
        // A transport error can follow a successful publication. An explicit
        // refusal, on the other hand, may already have a durable failure receipt.
        if (!(error instanceof PortabilityError) || error.status >= 500)
          return record;
        if (error.code !== 'transfer_rejected') throw error;
        const result = await query(ctx, journal, record);
        if (result) return finish(result);
        record.status = 'failed';
        await recordOperation(journal, record);
        return record;
      }
      return finish((await query(ctx, journal, record)) ?? record);
    });
  };
  const busy = async () => {
    throw new PortabilityError(
      409,
      'operation_in_progress',
      'Move in progress. Retry with the same operation ID. After a restart the lock can take up to 60 seconds to expire.',
    );
  };
  return withOperation(journal, run, move ? busy : undefined, 0);
}
