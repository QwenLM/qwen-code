/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomUUID } from 'node:crypto';
import { lstatSync } from 'node:fs';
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
import type { LockOptions } from 'proper-lockfile';
import { SessionService } from '@qwen-code/qwen-code-core/services/sessionService.js';
import {
  hasReportDraftState,
  reportDraftPath,
} from '@qwen-code/qwen-code-core/services/session-report-storage.js';
import {
  SessionWriterError,
  type SessionWriterLease,
} from '@qwen-code/qwen-code-core/services/session-writer-lease.js';
import { atomicWriteFile } from '@qwen-code/qwen-code-core/atomicFileWrite';
import { preparePortableSession } from '@qwen-code/qwen-code-core/services/portable-session.js';
import {
  sessionBookmarksSidecarPathForTranscript,
  type PersistedSessionBookmark,
} from '@qwen-code/qwen-code-core/services/session-bookmarks-sidecar.js';
import { FsError } from '../fs/index.js';
import { createWorkspaceRuntimeSessionService } from '../workspace-runtime-storage.js';
import {
  RequestedSessionIdAdmissionError,
  type RequestedSessionIdAdmission,
  type RequestedSessionIdReservation,
} from '../session-id-admission.js';
import type { WorkspaceRuntime } from '../workspace-registry.js';
import { invalidateSessionListsAndMarkCatalog } from '../routes/session-catalog.js';
import {
  SessionArchivingError,
  WorkspaceDrainingError,
} from '../acp-session-bridge.js';
import {
  DaemonDrainingError,
  type SessionArchiveCoordinator,
} from '../server/session-archive.js';
import {
  check,
  PortabilityError,
  readMoveTitle,
  sha,
  type PortableContext,
} from './bundle.js';
import {
  checkImportFiles,
  restoreFiles,
  type ImportEntry,
} from './import-files.js';
import { operationKey, readBundle, fileDigest } from './input.js';
import {
  bookmarkContent,
  bookmarksMatchVersion,
  bookmarkVersion,
  rollbackPublishedBookmarks,
  type BookmarkIdentity,
} from './portable-bookmarks.js';

export interface ImportDeps {
  archiveCoordinator: SessionArchiveCoordinator;
  requestedSessionIdAdmission: RequestedSessionIdAdmission;
}

export const importOptions = z
  .object({
    workspaceGeneration: z.string().min(1),
    idPolicy: z.enum(['preserve', 'regenerate']),
    includeArtifacts: z.boolean(),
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
  if (error instanceof WorkspaceDrainingError)
    return new PortabilityError(409, error.code, 'The workspace is stopping.');
  if (error instanceof SessionArchivingError)
    return new PortabilityError(409, 'session_archiving', error.message);
  if (error instanceof FsError) {
    if ((error.cause as NodeJS.ErrnoException)?.code === 'ENOSPC')
      return portabilityError(error.cause);
    return new PortabilityError(
      error.status,
      error.kind,
      error.kind === 'file_already_exists'
        ? 'A destination path is already in use.'
        : 'Cannot restore a file in this workspace.',
    );
  }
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

export function operationPath(
  runtime: WorkspaceRuntime,
  operationId: string,
  receiverId?: string,
) {
  return path.join(
    operationsDir(runtime),
    sha(
      (receiverId ? 'receive\0' + receiverId + '\0' : 'import\0') +
        operationKey.parse(operationId),
    ) + '.json',
  );
}

export async function readOperation<T>(file: string): Promise<T | undefined> {
  try {
    return JSON.parse(await readFile(file, 'utf8')) as T;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw e;
  }
}

export async function recordOperation(file: string, state: unknown) {
  await atomicWriteFile(file, JSON.stringify(state), {
    mode: 0o600,
    flush: true,
  });
}

export async function withOperation<T>(
  file: string,
  run: () => Promise<T>,
  busy?: () => Promise<T>,
  retries: LockOptions['retries'] = busy
    ? { retries: 4, minTimeout: 20, maxTimeout: 120 }
    : 0,
) {
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  let release;
  try {
    release = await lockfile.lock(file, {
      realpath: false,
      stale: 60_000,
      retries,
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

export interface ImportRecord {
  directory?: string;
  transfer?: { receiverId: string; digest: string; includeArtifacts: boolean };
  input: string;
  historyDigest?: string;
  created?: ImportEntry[];
  candidate?: {
    dev: number;
    ino: number;
    suffix: string;
    bookmark?: BookmarkIdentity;
  };
  state: {
    status: 'pending' | 'succeeded' | 'failed';
    operationId: string;
    workspaceId: string;
    workspaceCwd: string;
    sessionId?: string;
    artifacts: Array<{
      artifactId: string;
      title: string;
      status: string;
      relativePath?: string;
    }>;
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
  record.state.artifacts = [];
  record.state.error = { code, message, retryable: status >= 500 };
}

// Imports publish legacy JSONL. A later Harness session with the same ID can
// change the preferred read path, but not where this operation staged files.
function importTranscriptPath(service: SessionService, sessionId: string) {
  return path.join(
    service.getChatsDirForArchiveState('active'),
    sessionId + '.jsonl',
  );
}

export function assertDestinationReportStateAbsent(
  service: SessionService,
  sessionId: string,
) {
  const file = reportDraftPath(
    path.dirname(service.getChatsDirForArchiveState('active')),
    sessionId,
  );
  check(
    !hasReportDraftState(file),
    'session_artifact_snapshot',
    'The destination has saved report state for this ID. Resolve that state or import with a new session ID.',
    409,
  );
}

async function rollbackImportCopies(
  ctx: PortableContext,
  record: ImportRecord,
) {
  const { candidate } = record;
  if (!candidate?.bookmark && !record.created?.length) return;
  const sessionId = importSessionId(record);
  if (candidate?.bookmark) {
    ctx.assertCurrent();
    const service = createWorkspaceRuntimeSessionService(ctx.runtime);
    rollbackPublishedBookmarks(
      importTranscriptPath(service, sessionId),
      candidate.bookmark,
      candidate,
    );
  }
  if (record.created?.length)
    await checkImportFiles(ctx, sessionId, record.created, 'rollback');
}

async function reconcile(
  ctx: PortableContext,
  journal: string,
  record: ImportRecord,
) {
  if (record.state.status !== 'pending') return record;
  ctx.assertCurrent();
  check(
    record.state.workspaceId === ctx.runtime.workspaceId &&
      record.state.workspaceCwd === ctx.runtime.workspaceCwd,
    'workspace_changed',
    'The destination workspace changed.',
    409,
  );
  const service = createWorkspaceRuntimeSessionService(ctx.runtime);
  const location =
    record.historyDigest &&
    (await service.getSessionLocation(importSessionId(record)));
  if (location) {
    try {
      await verifyImport(ctx, record);
      record.state.status = 'succeeded';
    } catch (error) {
      ctx.assertCurrent();
      // Another session can claim this ID between the two publication links.
      const candidate = record.candidate;
      if (location === 'active' && candidate?.bookmark) {
        rollbackPublishedBookmarks(
          importTranscriptPath(service, importSessionId(record)),
          candidate.bookmark,
          candidate,
        );
      }
      failImport(record, error);
    }
    if (record.state.status === 'succeeded')
      invalidateSessionListsAndMarkCatalog(ctx.runtime, ['active']);
  } else {
    record.state.status = 'failed';
    record.state.artifacts = [];
    record.state.error = {
      code: 'import_interrupted',
      retryable: true,
      message:
        'Import interrupted before publication. Retry with the same file.',
    };
    try {
      await rollbackImportCopies(ctx, record);
    } catch (error) {
      ctx.assertCurrent();
      failImport(record, error);
    }
  }
  const candidate = record.candidate;
  if (candidate) {
    const file = importTranscriptPath(service, importSessionId(record));
    const suffix = '.import-' + candidate.suffix;
    const removeStagedCopy = async (
      temp: string,
      identity: { dev: number; ino: number },
    ) => {
      const stat = await lstat(temp).catch(() => undefined);
      if (stat && stat.dev === identity.dev && stat.ino === identity.ino) {
        ctx.assertCurrent();
        // Cleanup must not keep a verified outcome pending on a read-only directory.
        await unlink(temp).catch(() => undefined);
      }
    };
    await removeStagedCopy(file + suffix, candidate);
    if (candidate.bookmark)
      await removeStagedCopy(
        sessionBookmarksSidecarPathForTranscript(file) + suffix,
        candidate.bookmark,
      );
  }
  await recordOperation(journal, record);
  return record;
}

/** Reconcile a lost acknowledgement only after the original writer left. */
function checkDirectory(record: ImportRecord | undefined, directory?: string) {
  check(
    !record || record.directory === directory,
    'target_changed',
    'Destination directory changed.',
    409,
  );
}

export async function readImport(
  ctx: PortableContext,
  journal: string,
  directory?: string,
) {
  const previous = await readOperation<ImportRecord>(journal);
  checkDirectory(previous, directory);
  if (previous?.state.status !== 'pending') return previous;
  return withOperation(
    journal,
    async () => {
      const current = await readOperation<ImportRecord>(journal);
      checkDirectory(current, directory);
      return current && reconcile(ctx, journal, current);
    },
    async () => previous,
  );
}

export async function verifyImport(
  ctx: PortableContext,
  record: ImportRecord,
  verifyMove = false,
) {
  const { runtime } = ctx;
  const sessionId = importSessionId(record);
  ctx.assertCurrent();
  const service = createWorkspaceRuntimeSessionService(runtime);
  const file = service.getSessionTranscriptPath(sessionId);
  const stat = await lstat(file).catch(() => undefined);
  check(
    stat &&
      stat.isFile() &&
      (!record.candidate ||
        (stat.dev === record.candidate.dev &&
          stat.ino === record.candidate.ino)) &&
      (await service.getSessionLocation(sessionId)) === 'active' &&
      (await fileDigest(file)) === record.historyDigest &&
      ((!verifyMove && !record.candidate?.bookmark) ||
        bookmarksMatchVersion(file, record.candidate?.bookmark?.version)),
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
  if (verifyMove) {
    // Resuming the imported session can recreate its title sidecar.
    const title = readMoveTitle(file, 'target_changed')?.payload;
    const { customTitle, titleSource } = projection.runtime.recording;
    check(
      !title ||
        (title.customTitle === customTitle?.trim() &&
          title.titleSource === (titleSource ?? 'manual')),
      'target_changed',
      'The destination title changed.',
      409,
    );
  }
  if (record.created?.length) {
    const restored = record.state.artifacts.filter(
      (a) => a.status === 'restored',
    );
    check(
      projection.runtime.artifactSnapshot?.artifacts.length === restored.length,
      'invalid_session',
      'Restored files were not registered.',
    );
    await checkImportFiles(ctx, sessionId, record.created, 'verify');
  }
  ctx.assertCurrent();
}

async function publish(
  ctx: PortableContext,
  record: ImportRecord,
  journal: string,
  jsonl: string,
  stage: string,
  lease: SessionWriterLease,
  assertRollbackCurrent: () => void,
  bookmarks?: readonly PersistedSessionBookmark[],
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
  const file = importTranscriptPath(service, sessionId);
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const suffix = randomUUID();
  const temp = file + '.import-' + suffix;
  const bookmarkFile = sessionBookmarksSidecarPathForTranscript(file);
  let stagedBookmarks: string | undefined;
  try {
    await writeFile(temp, jsonl, { flag: 'wx', mode: 0o600, flush: true });
    const { dev, ino } = await lstat(temp);
    record.candidate = { dev, ino, suffix };
    record.historyDigest = sha(jsonl);
    const version = bookmarks && bookmarkVersion(bookmarks);
    if (version && bookmarks) {
      const bookmarkTemp = bookmarkFile + '.import-' + suffix;
      await writeFile(bookmarkTemp, bookmarkContent(bookmarks), {
        flag: 'wx',
        mode: 0o600,
        flush: true,
      });
      stagedBookmarks = bookmarkTemp;
      const { dev, ino } = await lstat(bookmarkTemp);
      record.candidate.bookmark = { dev, ino, version };
    }
    await recordOperation(journal, record);
    await lease.assertOwnedAndUnchanged();
    ctx.assertCurrent();
    if (stagedBookmarks) {
      check(
        !lstatSync(file, { throwIfNoEntry: false }),
        'session_conflict',
        'The session or file is already in use.',
        409,
      );
      await link(stagedBookmarks, bookmarkFile);
      ctx.assertCurrent();
    }
    try {
      await link(temp, file);
    } catch (error) {
      const candidate = record.candidate;
      if (
        (error as NodeJS.ErrnoException).code === 'EEXIST' &&
        candidate?.bookmark
      ) {
        assertRollbackCurrent();
        lease.assertCleanupOwned();
        rollbackPublishedBookmarks(file, candidate.bookmark, candidate);
      }
      throw error;
    }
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
    if (stagedBookmarks) await unlink(stagedBookmarks).catch(() => undefined);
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
    transfer?: {
      directory: string;
      receiverId: string;
      sessionId: string;
      assertGranted: () => void;
    };
  },
) {
  const { runtime } = ctx;
  const { file, filename, digest, stage, operationId, options } = source;
  const { transfer } = source;
  // Revocation stops further writes. Rollback still needs the original
  // workspace checks to remove unchanged copies created by this operation.
  const writer = transfer
    ? {
        ...ctx,
        assertCurrent() {
          ctx.assertCurrent();
          transfer.assertGranted();
        },
      }
    : ctx;
  const journal = operationPath(runtime, operationId, transfer?.receiverId);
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
    checkDirectory(existing, transfer?.directory);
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
      writer.assertCurrent();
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
        ...(transfer && {
          directory: transfer.directory,
          transfer: {
            receiverId: transfer.receiverId,
            digest,
            includeArtifacts: options.includeArtifacts,
          },
        }),
        created: existing?.created?.filter(
          (entry) =>
            options.idPolicy === 'regenerate' &&
            'relativePath' in entry &&
            !entry.content &&
            entry.relativePath === 'imports/' + existing.state.sessionId,
        ),
        state: {
          operationId,
          sessionId: transfer?.sessionId ?? existing?.state.sessionId,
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
        const bundle = await readBundle(
          file,
          filename,
          options.includeArtifacts ? stage : undefined,
        );
        check(
          !bundle.manifest?.bookmarks || options.idPolicy === 'preserve',
          'invalid_session_bundle',
          'Session bookmarks require keeping the original session ID.',
        );
        if (transfer) {
          check(
            bundle.sourceSessionId === transfer.sessionId &&
              bundle.manifest?.artifactMode ===
                (options.includeArtifacts ? 'complete' : 'excluded') &&
              (!options.includeArtifacts ||
                !bundle.manifest.artifactsIncomplete),
            'transfer_mismatch',
            'The session or its files do not match the transfer.',
          );
        }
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
              original.artifacts.every((a) => {
                const item = claims.get(a.id);
                if (!item || !transfer) return !!item;
                if (!options.includeArtifacts)
                  return item.status === 'excluded';
                return (
                  item.status ===
                  (a.storage === 'external_url' ? 'reference' : 'included')
                );
              }),
          );
        ctx.assertCurrent();
        assertDestinationReportStateAbsent(
          createWorkspaceRuntimeSessionService(runtime),
          sessionId,
        );
        reservation = await deps.requestedSessionIdAdmission.reserveCreate(
          sessionId,
          runtime,
        );
        return await deps.archiveCoordinator.runExclusiveAfterShared(
          sessionId,
          async () => {
            writer.assertCurrent();
            const lease = await createWorkspaceRuntimeSessionService(
              runtime,
            ).acquireSessionWriterLease(sessionId, {
              processKind: 'daemon',
              reclaimPolicy: 'local',
            });
            try {
              record.created ??= [];
              const save = () => recordOperation(journal, record);
              if (bundle.files.size) await save();
              const restoredArtifacts = await restoreFiles(
                writer,
                sessionId,
                bundle,
                original,
                regenerate,
                record.created,
                save,
              );
              const artifacts = original.artifacts.map(({ id, title }) => {
                const status = claims.get(id)?.status ?? 'excluded';
                const restored = restoredArtifacts.get(id);
                return {
                  artifactId: id,
                  title,
                  status: restored
                    ? 'restored'
                    : status === 'included'
                      ? 'skipped'
                      : status,
                  ...(restored?.workspacePath && {
                    relativePath: restored.workspacePath,
                  }),
                };
              });
              record.state.artifacts = artifacts;
              const { jsonl } = preparePortableSession(
                original.jsonl,
                bundle.sourceSessionId,
                {
                  cwd: runtime.workspaceCwd,
                  sessionId,
                  restoredArtifacts,
                  skippedReasons: new Map(
                    artifacts
                      .filter((item) => item.status !== 'restored')
                      .map((item) => [item.artifactId, item.status]),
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
              await publish(
                writer,
                record,
                journal,
                jsonl,
                stage,
                lease,
                ctx.assertCurrent,
                bundle.manifest?.bookmarks,
              );
              record.state.status = 'succeeded';
              await save();
            } finally {
              await lease.release();
            }
            invalidateSessionListsAndMarkCatalog(runtime, ['active']);
            return record;
          },
        );
      } catch (error) {
        let failure = error;
        if (record.state.status !== 'succeeded') {
          if (record.created?.length || record.candidate?.bookmark) {
            ctx.assertCurrent();
            const sessionId = importSessionId(record);
            const service = createWorkspaceRuntimeSessionService(runtime);
            // A crash after publication can leave the receipt pending. Preserve
            // all copies while the target transcript may still reference them.
            if (
              !record.candidate ||
              !(await service.getSessionLocation(sessionId))
            ) {
              try {
                await rollbackImportCopies(ctx, record);
              } catch (cleanupError) {
                ctx.assertCurrent();
                failure = cleanupError;
              }
            }
          }
          failImport(record, failure);
          await recordOperation(journal, record);
        }
        throw failure;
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
    // Wait out the first writer's slow initial receipt fsync on loaded hosts.
    { retries: 10, minTimeout: 50, maxTimeout: 500 },
  );
}
