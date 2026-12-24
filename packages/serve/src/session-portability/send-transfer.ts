/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createWriteStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { readCronTasks } from '@qwen-code/qwen-code-core/services/cronTasksFile.js';
import {
  sessionLiveOnBridge,
  sessionMoveIds,
} from '../server/session-archive.js';
import {
  createWorkspaceRuntimeSessionService,
  runWithWorkspaceRuntimeStorage,
} from '../workspace-runtime-storage.js';
import {
  check,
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
import { fileDigest, operationKey, withStaging } from './input.js';
import { portableContext, type PortabilityDeps } from './routes.js';
import {
  confirm,
  preflight,
  upload,
  type TransferSnapshot,
  type TransferInput,
} from './transfer-client.js';

type Status =
  | 'awaiting_confirmation'
  | 'confirmed'
  | 'target_changed'
  | 'failed';

interface TransferRecord {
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
): Promise<TransferSnapshot> {
  const { sessionId, includeArtifacts } = input;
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
  // The bridge can check its own sessions, but another process may be mid-turn.
  const lease = sessionLiveOnBridge(bridge, sessionId)
    ? undefined
    : await service.acquireSessionWriterLease(sessionId, {
        processKind: 'daemon',
        reclaimPolicy: 'local',
        takeoverPolicy: 'certified',
      });
  try {
    const { stream, artifacts, sourceVersion } = await prepareSessionBundle(
      ctx,
      sessionId,
      includeArtifacts ? stage : undefined,
      new Date(exportedAt),
    );
    await pipeline(
      stream,
      createWriteStream(file, { flags: 'wx', mode: 0o600 }),
    );
    const sizeBytes = (await stat(file)).size;
    const digest = await fileDigest(file);
    if (lease) {
      await lease.assertOwnedAndUnchanged();
    } else {
      check(
        sessionLiveOnBridge(bridge, sessionId),
        'session_changed',
        'Session unloaded while exporting.',
        409,
      );
    }
    ctx.assertCurrent();
    return {
      ...input,
      exportedAt,
      sourceVersion: sourceVersion!,
      sizeBytes,
      digest,
      artifacts: artifacts.map(({ artifactId, status }) => ({
        artifactId,
        status: status === 'included' ? 'restored' : status,
      })),
    };
  } finally {
    await lease?.release();
  }
}

async function query(
  ctx: PortableContext,
  journal: string,
  record: TransferRecord,
) {
  if (record.status === 'target_changed') return record;
  let status: Status | 'missing';
  try {
    status = await confirm(record.item);
  } catch (error) {
    if (error instanceof PortabilityError && error.code === 'target_changed')
      status = 'target_changed';
    else return { ...record, status: 'awaiting_confirmation' as const };
  }
  ctx.assertCurrent();
  if (status === 'missing') {
    if (record.status !== 'confirmed') return undefined;
    status = 'target_changed';
  }
  if (status !== record.status) {
    await recordOperation(journal, { item: record.item, status });
  }
  return { item: record.item, status };
}

export async function getTransferStatus(
  deps: PortabilityDeps,
  sourceWorkspaceId: string,
  operationId: string,
) {
  const ctx = portableContext(deps, sourceWorkspaceId);
  const journal = journalPath(ctx, operationId);
  const read = async () => {
    const record = await readOperation<TransferRecord>(journal);
    ctx.assertCurrent();
    check(
      record && record.item.sourceWorkspaceId === sourceWorkspaceId,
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
      item: (await read()).item,
      status: 'awaiting_confirmation' as const,
    }),
  );
}

// Internal driver only. A confirmed receipt does not authorize source removal.
export async function sendTransfer(
  deps: PortabilityDeps,
  input: TransferInput,
) {
  const { sessionId, sourceWorkspaceId, sourceGeneration, operationId } = input;
  sessionIdSchema.parse(sessionId);
  const ctx = portableContext(deps, sourceWorkspaceId, sourceGeneration);
  const journal = journalPath(ctx, operationId);
  return withOperation(journal, async () => {
    const previous = await readOperation<TransferRecord>(journal);
    if (previous) {
      check(
        sameRequest(input, previous.item),
        'operation_conflict',
        'The transfer selection changed.',
        409,
      );
      const result = await query(ctx, journal, previous);
      if (result && result.status !== 'failed') return result;
    }
    return withStaging(operationsDir(ctx.runtime), async (stage) => {
      const file = path.join(stage, 'session.zip');
      const exportedAt = previous?.item.exportedAt ?? new Date().toISOString();
      const item = await deps.archiveCoordinator.runExclusiveAfterShared(
        sessionId,
        () =>
          runWithWorkspaceRuntimeStorage(ctx.runtime, () =>
            prepare(ctx, input, stage, file, exportedAt),
          ),
      );
      check(
        !previous ||
          (item.sourceVersion === previous.item.sourceVersion &&
            item.digest === previous.item.digest),
        'source_changed',
        'The source changed. Start a new transfer.',
        409,
      );
      const link = await preflight(item);
      ctx.assertCurrent();
      const record: TransferRecord = { item, status: 'awaiting_confirmation' };
      await recordOperation(journal, record);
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
        if (result) return result;
        record.status = 'failed';
        await recordOperation(journal, record);
        return record;
      }
      return (await query(ctx, journal, record)) ?? record;
    });
  });
}
