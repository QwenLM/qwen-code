/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomUUID } from 'node:crypto';
import path from 'node:path';
import {
  link,
  lstat,
  mkdir,
  readFile,
  statfs,
  unlink,
  writeFile,
} from 'node:fs/promises';
import { z } from 'zod';
import lockfile from 'proper-lockfile';
import { SessionService } from '@qwen-code/qwen-code-core/services/sessionService.js';
import { SessionWriterError } from '@qwen-code/qwen-code-core/services/session-writer-lease.js';
import { atomicWriteFile } from '@qwen-code/qwen-code-core/atomicFileWrite';
import { preparePortableSession } from '@qwen-code/qwen-code-core/services/portable-session.js';
import { createWorkspaceRuntimeSessionService } from '../workspace-runtime-storage.js';
import {
  RequestedSessionIdAdmissionError,
  type RequestedSessionIdAdmission,
  type RequestedSessionIdReservation,
} from '../session-id-admission.js';
import type { WorkspaceRuntime } from '../workspace-registry.js';
import { invalidateSessionListsAndMarkCatalog } from '../routes/session-catalog.js';
import { SessionArchivingError } from '../acp-session-bridge.js';
import {
  DaemonDrainingError,
  type SessionArchiveCoordinator,
} from '../server/session-archive.js';
import {
  check,
  PortabilityError,
  sha,
  type PortableContext,
} from './bundle.js';
import { operationKey, readBundle, fileDigest } from './input.js';

export interface ImportDeps {
  archiveCoordinator: SessionArchiveCoordinator;
  requestedSessionIdAdmission: RequestedSessionIdAdmission;
}

export const importOptions = z
  .object({
    workspaceGeneration: z.string().min(1),
    idPolicy: z.enum(['preserve', 'regenerate']),
    includeArtifacts: z.literal(false),
  })
  .strict();

export function portabilityError(error: unknown) {
  if (error instanceof PortabilityError) return error;
  if (error instanceof SessionWriterError)
    return new PortabilityError(
      error.httpStatus,
      error.errorKind,
      error.message,
    );
  if (error instanceof RequestedSessionIdAdmissionError)
    return new PortabilityError(
      error.code === 'session_id_admission_unavailable' ? 503 : 409,
      error.code,
      error.message,
    );
  if (error instanceof DaemonDrainingError)
    return new PortabilityError(503, error.code, error.message);
  if (error instanceof SessionArchivingError)
    return new PortabilityError(409, 'session_archiving', error.message);
  const code = (error as NodeJS.ErrnoException)?.code;
  if (code === 'ENOSPC')
    return new PortabilityError(
      507,
      'insufficient_space',
      'Not enough free space.',
    );
  if (code === 'EIO')
    return new PortabilityError(503, 'io_error', 'Session storage I/O failed.');
  if (code === 'EEXIST' || code === 'ELOCKED')
    return new PortabilityError(
      409,
      'session_conflict',
      'The session or file is already in use.',
    );
  if (code === 'EACCES' || code === 'EPERM')
    return new PortabilityError(
      403,
      'session_access_denied',
      'Session access denied.',
    );
  return new PortabilityError(
    422,
    'invalid_session_bundle',
    'Expected a valid native Qwen session bundle or UUID.jsonl file.',
  );
}

export function operationsDir(runtime: WorkspaceRuntime) {
  return path.join(
    runtime.sessionRuntimeBaseDir,
    'session-portability',
    sha(runtime.workspaceCwd),
  );
}

export function operationPath(runtime: WorkspaceRuntime, operationId: string) {
  return path.join(
    operationsDir(runtime),
    sha('import\0' + operationKey.parse(operationId)) + '.json',
  );
}

async function readOperation<T>(file: string): Promise<T | undefined> {
  try {
    return JSON.parse(await readFile(file, 'utf8')) as T;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw e;
  }
}

async function recordOperation(file: string, state: unknown) {
  await atomicWriteFile(file, JSON.stringify(state), {
    mode: 0o600,
    flush: true,
  });
}

async function withOperation<T>(
  file: string,
  run: () => Promise<T>,
  busy?: () => Promise<T>,
) {
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  let release;
  try {
    release = await lockfile.lock(file, {
      realpath: false,
      stale: 60_000,
      retries: busy ? { retries: 4, minTimeout: 20, maxTimeout: 120 } : 0,
    });
  } catch (error) {
    if (busy && (error as NodeJS.ErrnoException).code === 'ELOCKED')
      return busy();
    throw error;
  }
  try {
    return await run();
  } finally {
    await release();
  }
}

interface ImportRecord {
  input: string;
  historyDigest?: string;
  candidate?: { dev: number; ino: number; suffix: string };
  state: {
    status: 'pending' | 'succeeded' | 'failed';
    operationId: string;
    workspaceId: string;
    workspaceCwd: string;
    sessionId?: string;
    artifacts: Array<{ artifactId: string; title: string; status: string }>;
    error?: { code: string; message: string; retryable?: boolean };
  };
}

// A rejected bundle may never have supplied a session ID.
function importSessionId(record: ImportRecord) {
  const id = record.state.sessionId;
  check(id);
  return id;
}

function failImport(record: ImportRecord, error: unknown) {
  const { code, message, status } = portabilityError(error);
  record.state.status = 'failed';
  record.state.error = { code, message, retryable: status >= 500 };
}

async function reconcile(
  ctx: PortableContext,
  journal: string,
  record: ImportRecord,
) {
  if (record.state.status !== 'pending') return record;
  ctx.assertCurrent();
  const service = createWorkspaceRuntimeSessionService(ctx.runtime);
  if (
    record.historyDigest &&
    (await service.getSessionLocation(importSessionId(record)))
  ) {
    try {
      await verifyImport(ctx, record);
      record.state.status = 'succeeded';
    } catch (error) {
      ctx.assertCurrent();
      failImport(record, error);
    }
    if (record.state.status === 'succeeded')
      invalidateSessionListsAndMarkCatalog(ctx.runtime, ['active']);
  } else {
    record.state.status = 'failed';
    record.state.error = {
      code: 'import_interrupted',
      retryable: true,
      message:
        'Import interrupted before publication. Retry with the same file.',
    };
  }
  if (record.candidate) {
    const file = service.getSessionTranscriptPath(importSessionId(record));
    const temp = file + '.import-' + record.candidate.suffix;
    const stat = await lstat(temp).catch(() => undefined);
    if (
      stat &&
      stat.dev === record.candidate.dev &&
      stat.ino === record.candidate.ino
    ) {
      ctx.assertCurrent();
      // Cleanup must not keep a verified outcome pending on a read-only directory.
      await unlink(temp).catch(() => undefined);
    }
  }
  await recordOperation(journal, record);
  return record;
}

/** Reconcile a lost acknowledgement only after the original writer left. */
export async function readImport(ctx: PortableContext, journal: string) {
  const previous = await readOperation<ImportRecord>(journal);
  if (previous?.state.status !== 'pending') return previous;
  return withOperation(
    journal,
    async () => {
      const current = await readOperation<ImportRecord>(journal);
      return current && reconcile(ctx, journal, current);
    },
    async () => previous,
  );
}

async function verifyImport(ctx: PortableContext, record: ImportRecord) {
  const { runtime } = ctx;
  const sessionId = importSessionId(record);
  ctx.assertCurrent();
  const service = createWorkspaceRuntimeSessionService(runtime);
  const stat = await lstat(service.getSessionTranscriptPath(sessionId)).catch(
    () => undefined,
  );
  check(
    stat &&
      stat.isFile() &&
      (!record.candidate ||
        (stat.dev === record.candidate.dev &&
          stat.ino === record.candidate.ino)) &&
      (await service.getSessionLocation(sessionId)) === 'active' &&
      (await fileDigest(service.getSessionTranscriptPath(sessionId))) ===
        record.historyDigest,
    'target_changed',
    'The destination session changed.',
    409,
  );
  const projection = await service.readRestoreProjection(sessionId, {
    replay: { kind: 'all', hideInheritedHistory: false },
  });
  check(
    projection?.runtime.apiHistory.length && projection.replay?.records.length,
    'invalid_session',
    'Session history cannot be restored.',
  );
  ctx.assertCurrent();
}

async function publish(
  ctx: PortableContext,
  record: ImportRecord,
  journal: string,
  jsonl: string,
  stage: string,
) {
  const { runtime } = ctx;
  const sessionId = importSessionId(record);
  const trial = new SessionService(runtime.workspaceCwd, {
    runtimeBaseDir: stage,
    allowPersistedIndexCache: false,
  });
  const candidate = trial.getSessionTranscriptPath(sessionId);
  await mkdir(path.dirname(candidate), { recursive: true, mode: 0o700 });
  await writeFile(candidate, jsonl, { flag: 'wx', mode: 0o600 });
  const projected = await trial.readRestoreProjection(sessionId, {
    replay: { kind: 'none' },
  });
  check(
    projected?.runtime.apiHistory.length,
    'invalid_session',
    'Session cannot resume.',
  );
  const service = createWorkspaceRuntimeSessionService(runtime);
  const file = service.getSessionTranscriptPath(sessionId);
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const suffix = randomUUID();
  const temp = file + '.import-' + suffix;
  const lease = await service.acquireSessionWriterLease(sessionId, {
    processKind: 'daemon',
    reclaimPolicy: 'local',
  });
  try {
    await writeFile(temp, jsonl, { flag: 'wx', mode: 0o600, flush: true });
    const { dev, ino } = await lstat(temp);
    record.candidate = { dev, ino, suffix };
    record.historyDigest = sha(jsonl);
    await recordOperation(journal, record);
    await lease.assertOwnedAndUnchanged();
    ctx.assertCurrent();
    await link(temp, file);
    try {
      await verifyImport(ctx, record);
    } catch (error) {
      const original = await lstat(temp);
      const current = await lstat(file);
      if (
        original.dev === current.dev &&
        original.ino === current.ino &&
        (await fileDigest(file)) === record.historyDigest
      )
        await unlink(file);
      throw error;
    }
  } finally {
    await unlink(temp).catch(() => undefined);
    await lease.release();
  }
}

export async function importSession(
  deps: ImportDeps,
  ctx: PortableContext,
  source: {
    file: string;
    filename: string;
    digest: string;
    stage: string;
    operationId: string;
    options: z.infer<typeof importOptions>;
  },
) {
  const { runtime } = ctx;
  const { file, filename, digest, stage, operationId, options } = source;
  const journal = operationPath(runtime, operationId);
  const input = sha(
    JSON.stringify([
      digest,
      filename,
      options.idPolicy,
      options.includeArtifacts,
      runtime.workspaceId,
    ]),
  );
  const previous = async () => {
    ctx.assertCurrent();
    const existing = await readOperation<ImportRecord>(journal);
    check(
      !existing || existing.input === input,
      'operation_conflict',
      'This operation ID has different input.',
      409,
    );
    return existing;
  };
  return withOperation(
    journal,
    async () => {
      const existing = await previous();
      if (existing) {
        await reconcile(ctx, journal, existing);
        if (
          existing.state.status === 'succeeded' ||
          existing.state.error?.code === 'target_changed'
        )
          return existing;
      }
      const record: ImportRecord = {
        input,
        state: {
          operationId,
          sessionId: existing?.state.sessionId,
          workspaceCwd: runtime.workspaceCwd,
          workspaceId: runtime.workspaceId,
          status: 'pending',
          artifacts: [],
        },
      };
      // A retry must stop reporting the previous failure before decoding or waiting for the ID.
      await recordOperation(journal, record);
      let reservation: RequestedSessionIdReservation | undefined;
      try {
        const bundle = await readBundle(file, filename);
        const regenerate = options.idPolicy === 'regenerate';
        const sessionId =
          record.state.sessionId ??
          (regenerate ? randomUUID() : bundle.sourceSessionId);
        record.state.sessionId = sessionId;
        const original = preparePortableSession(
          bundle.history,
          bundle.sourceSessionId,
        );
        const claims = new Map(
          bundle.manifest?.artifacts.map((a) => [a.artifactId, a]) ?? [],
        );
        if (bundle.manifest)
          check(
            claims.size === original.artifacts.length &&
              original.artifacts.every((a) => claims.has(a.id)),
          );
        const artifacts = original.artifacts.map(({ id, title }) => {
          const status = claims.get(id)?.status ?? 'excluded';
          return {
            artifactId: id,
            title,
            status: status === 'included' ? 'skipped' : status,
          };
        });
        const { jsonl } = preparePortableSession(
          original.jsonl,
          bundle.sourceSessionId,
          {
            cwd: runtime.workspaceCwd,
            sessionId,
            skippedReasons: new Map(
              artifacts.map((item) => [item.artifactId, item.status]),
            ),
          },
        );
        const { bavail, bsize } = await statfs(stage);
        check(
          bavail * bsize >= 2 * Buffer.byteLength(jsonl),
          'insufficient_space',
          'Not enough free space.',
          507,
        );
        ctx.assertCurrent();
        record.state.artifacts = artifacts;
        reservation = await deps.requestedSessionIdAdmission.reserveCreate(
          sessionId,
          runtime,
        );
        return await deps.archiveCoordinator.runExclusiveAfterShared(
          sessionId,
          async () => {
            ctx.assertCurrent();
            await publish(ctx, record, journal, jsonl, stage);
            record.state.status = 'succeeded';
            await recordOperation(journal, record);
            invalidateSessionListsAndMarkCatalog(runtime, ['active']);
            return record;
          },
        );
      } catch (error) {
        if (record.state.status !== 'succeeded') {
          failImport(record, error);
          await recordOperation(journal, record);
        }
        throw error;
      } finally {
        reservation?.release();
      }
    },
    async () => {
      const record = await previous();
      check(
        record,
        'operation_in_progress',
        'An import with this ID is starting. Check again.',
        503,
      );
      return record;
    },
  );
}
