/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { createDebugLogger } from '@qwen-code/qwen-code-core/utils/debugLogger.js';
import { SessionMoveError } from '@qwen-code/qwen-code-core/services/session-errors.js';
import {
  hasReportDraftState,
  hasReportDraftTemps,
  lockDraft,
  removeReportDraftTemps,
  reportDirectory,
  reportDraftPath,
} from '@qwen-code/qwen-code-core/services/session-report-storage.js';
import path from 'node:path';
import { openNoFollowWithParentIdentity } from '@qwen-code/qwen-code-core/noFollowOpen';
import type { SessionService } from '@qwen-code/qwen-code-core/services/sessionService.js';
import { renameWithRetry } from '@qwen-code/qwen-code-core/atomicFileWrite';
import type { ReportDocumentV1 } from '@qwen-code/web-templates';

function draftPath(service: SessionService, id: string) {
  return reportDraftPath(
    path.dirname(service.getChatsDirForArchiveState('active')),
    id,
  );
}

async function movableDraftRevision(service: SessionService, id: string) {
  const file = draftPath(service, id);
  if (!hasReportDraftState(file)) return;
  if (hasReportDraftTemps(file))
    throw new SessionMoveError(id, 'artifact_snapshot');
  let current: fs.Stats | undefined;
  try {
    current = fs.lstatSync(file, { throwIfNoEntry: false });
  } catch {
    throw new SessionMoveError(id, 'artifact_snapshot');
  }
  if (!current) throw new SessionMoveError(id, 'artifact_snapshot');
  const draft = await readDraft(file).catch(() => {
    throw new SessionMoveError(id, 'artifact_snapshot');
  });
  if (draft.document !== null)
    throw new SessionMoveError(id, 'artifact_snapshot');
  return draft.revision;
}

export async function assertReportDraftTransferable(
  service: SessionService,
  id: string,
) {
  if (hasReportDraftState(draftPath(service, id)))
    throw new SessionMoveError(id, 'artifact_snapshot');
}

export async function checkReportMove(
  source: SessionService,
  target: SessionService,
  id: string,
) {
  const from = draftPath(source, id);
  const to = draftPath(target, id);
  if (from === to) return {};
  const revision = await movableDraftRevision(source, id);
  if (!hasReportDraftState(to)) return { revision };
  // A previous attempt may have staged this exact empty revision before
  // publishing the transcript. Leave all other destination state intact.
  if (
    revision !== undefined &&
    !hasReportDraftTemps(to) &&
    (await target.getSessionLocation(id)) === undefined &&
    (await target.findSessionIdIgnoringCase(id)) === undefined
  ) {
    const draft = await readDraft(to).catch(() => undefined);
    if (draft?.document === null && draft.revision === revision)
      return { revision, alreadyStaged: true };
  }
  throw new SessionMoveError(id, 'target_exists');
}

export async function withReportMove(
  source: SessionService,
  target: SessionService,
  ids: string[],
  assertCanMutate: () => void,
  publish: (assertReady: () => void) => Promise<void>,
  published: (id: string) => boolean,
) {
  if (
    source.getChatsDirForArchiveState('active') ===
    target.getChatsDirForArchiveState('active')
  )
    return publish(assertCanMutate);
  const entries = ids.map((id) => ({
    id,
    from: draftPath(source, id),
    to: draftPath(target, id),
  }));
  const locks: Array<Awaited<ReturnType<typeof lockDraft>>> = [];
  const createdDirs: string[] = [];
  const staged: Array<{
    entry: (typeof entries)[number];
    sourceStat: fs.Stats;
    targetStat?: fs.Stats;
  }> = [];
  const assertHeld = () => {
    for (const lock of locks) lock.assertHeld();
  };
  const assertReady = () => {
    assertCanMutate();
    assertHeld();
  };
  try {
    for (const file of [
      ...new Set(entries.flatMap(({ from, to }) => [from, to])),
    ].sort()) {
      assertCanMutate();
      if (!reportDirectory(file)) {
        const created = await mkdir(path.dirname(file), {
          recursive: true,
          mode: 0o700,
        });
        if (created) createdDirs.push(path.dirname(file));
      }
      locks.push(await lockDraft(file));
    }
    for (const entry of entries) {
      const { revision, alreadyStaged } = await checkReportMove(
        source,
        target,
        entry.id,
      );
      if (!revision) continue;
      assertReady();
      const sourceStat = fs.lstatSync(entry.from);
      if (alreadyStaged) {
        staged.push({ entry, sourceStat });
        continue;
      }
      const temp = `${entry.to}.move`;
      fs.rmSync(temp, { force: true });
      const fd = fs.openSync(temp, 'wx', 0o600);
      let tracked = false;
      try {
        let targetStat: fs.Stats;
        try {
          targetStat = fs.fstatSync(fd);
          fs.writeFileSync(fd, JSON.stringify({ revision, document: null }));
          fs.fsyncSync(fd);
        } finally {
          fs.closeSync(fd);
        }
        assertReady();
        fs.renameSync(temp, entry.to);
        staged.push({ entry, sourceStat, targetStat });
        tracked = true;
      } finally {
        if (!tracked) fs.rmSync(temp, { force: true });
      }
    }
    assertReady();
    await publish(assertReady);
  } finally {
    try {
      // Core may retain both transcripts after a partial rollback.
      assertHeld();
      for (const {
        entry: { id, from, to },
        sourceStat,
        targetStat,
      } of staged) {
        const moved = published(id);
        if (
          moved &&
          fs.lstatSync(source.getSessionTranscriptPath(id), {
            throwIfNoEntry: false,
          })
        )
          continue;
        const file = moved ? from : to;
        const expected = moved ? sourceStat : targetStat;
        const actual = fs.lstatSync(file, { throwIfNoEntry: false });
        if (
          expected &&
          actual?.dev === expected.dev &&
          actual.ino === expected.ino
        )
          fs.unlinkSync(file);
      }
    } finally {
      await Promise.all(locks.map((lock) => lock.release())).finally(() => {
        for (const dir of createdDirs) {
          try {
            fs.rmdirSync(dir);
          } catch {
            // The directory is no longer empty or was already removed.
          }
        }
      });
    }
  }
}

interface Draft {
  revision: number;
  // null is a deletion; undefined is a saved but non-renderable v1 draft.
  document: ReportDocumentV1 | null | undefined;
}

class DraftReadError extends Error {
  constructor(
    readonly discardable: boolean,
    readonly revision?: number,
  ) {
    super('Cannot read saved report');
    this.name = 'DraftReadError';
  }
}

// Probe the old v1 text rules only. Keep identities distinct and compact text
// so added placeholders cannot overflow a draft already at its byte limit.
function legacyProbe(raw: string, maxText: number) {
  const identities = new Map<string, number>();
  return JSON.parse(raw, function (this: unknown, key, value: unknown) {
    if (typeof value !== 'string') return value;
    const optional =
      Array.isArray(this) ||
      ['text', 'description', 'label', 'alt'].includes(key);
    if (
      !optional &&
      (!['title', 'id', 'sourceType', 'selection', 'key'].includes(key) ||
        !value.trim())
    )
      return value;
    if (value.length > maxText && Array.from(value).length > maxText)
      return value;
    if (key === 'id' || key === 'key') {
      if (!identities.has(value)) identities.set(value, identities.size);
      return String(identities.get(value));
    }
    return optional && key !== 'label' && key !== 'alt' ? '' : 'x';
  }) as Draft;
}

async function readDraft(file: string): Promise<Draft> {
  const { assertReportDocument, REPORT_LIMITS, ReportValidationError } =
    await import('@qwen-code/web-templates');
  const handle = await openNoFollowWithParentIdentity(file, {
    nonBlocking: true,
  }).catch((err: NodeJS.ErrnoException) => {
    if (err.code === 'ENOENT') return undefined;
    throw new DraftReadError(false);
  });
  if (!handle) return { revision: 0, document: null };
  try {
    const stat = await handle.stat().catch(() => {
      throw new DraftReadError(false);
    });
    if (!stat.isFile() || stat.nlink !== 1) throw new DraftReadError(true);
    if (stat.size > REPORT_LIMITS.maxDraftBytes + 128)
      throw new DraftReadError(false);
    const raw = await handle.readFile('utf8').catch(() => {
      throw new DraftReadError(false);
    });
    let saved: Draft;
    try {
      saved = JSON.parse(raw) as Draft;
      if (saved === null || typeof saved !== 'object')
        throw new Error('Invalid draft envelope');
    } catch {
      throw new DraftReadError(true);
    }
    const { revision, document } = saved;
    const envelope = saved as unknown as Record<string, unknown>;
    if (
      ('schemaVersion' in envelope && envelope['schemaVersion'] !== 1) ||
      (document !== null &&
        typeof document === 'object' &&
        'schemaVersion' in document &&
        (document as { schemaVersion?: unknown }).schemaVersion !== 1)
    )
      throw new DraftReadError(false);
    const documentRevision = document?.revision;
    if (
      Object.keys(saved).length !== 2 ||
      !Number.isSafeInteger(revision) ||
      revision < 1 ||
      (document !== null && documentRevision !== revision)
    ) {
      const lastRevision = Math.max(
        Number.isSafeInteger(revision) ? revision : 0,
        documentRevision !== undefined && Number.isSafeInteger(documentRevision)
          ? documentRevision
          : 0,
      );
      throw new DraftReadError(
        true,
        lastRevision > 0 ? lastRevision : undefined,
      );
    }
    if (document !== null) {
      try {
        assertReportDocument(document);
      } catch (err) {
        if (
          !(err instanceof ReportValidationError) ||
          err.code === 'unsupported-schema'
        )
          throw new DraftReadError(false);
        if (err.code !== 'invalid-field')
          throw new DraftReadError(true, revision);
        if (
          Buffer.byteLength(JSON.stringify(document)) >
          REPORT_LIMITS.maxDraftBytes
        )
          throw new DraftReadError(true, revision);
        try {
          const probe = legacyProbe(
            raw,
            REPORT_LIMITS.maxTextCharacters,
          ).document;
          assertReportDocument(probe, {
            maxDraftBytes: Math.max(
              REPORT_LIMITS.maxDraftBytes,
              Buffer.byteLength(JSON.stringify(probe)),
            ),
          });
        } catch {
          throw new DraftReadError(true, revision);
        }
        return { revision, document: undefined };
      }
    }
    return { revision, document };
  } catch (err) {
    if (err instanceof DraftReadError) throw err;
    throw new DraftReadError(false);
  } finally {
    await handle.close().catch(() => {});
  }
}

function nextRevision(revision?: number): number {
  if (revision !== undefined && revision < Number.MAX_SAFE_INTEGER)
    return revision + 1;
  // Start a new opaque numeric sequence when no further increment is possible.
  return 2 ** 51 + Number(randomBytes(8).readBigUInt64BE() >> 13n);
}

export function reportReplacementRequired(revision: number) {
  return {
    status: 422,
    body: {
      code: 'report_replacement_required',
      error: 'Saved report requires replacement',
      revision,
    },
  };
}

async function lockReportDraft(file: string) {
  try {
    return await lockDraft(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ELOCKED') throw error;
    return {
      status: 409,
      body: { code: 'report_busy', error: 'The report is busy. Try again.' },
    };
  }
}

export async function withSavedReport<T extends object>(
  service: SessionService,
  id: string,
  handoff: (document: ReportDocumentV1 | undefined, revision: number) => T,
  onDiscard?: (result: T) => void,
) {
  const file = draftPath(service, id);
  if (!reportDirectory(file)) return;
  const lock = await lockReportDraft(file);
  if ('status' in lock) return lock;
  let result: T | undefined;
  let failed = false;
  let failure: unknown;
  try {
    const { document, revision } = await readDraft(file);
    lock.assertHeld();
    if (document !== null) result = handoff(document, revision);
  } catch (error) {
    failed = true;
    failure = error;
  } finally {
    await lock.release().catch(() => {
      if (failed) {
        createDebugLogger('REPORT').warn(
          'Draft lock release failed after request error',
        );
        return;
      }
      if (!result || !('delivery' in result)) {
        if (result) onDiscard?.(result);
        throw new Error('Draft lock release failed');
      }
      createDebugLogger('REPORT').warn(
        'Draft lock release failed after publication handoff',
      );
    });
  }
  if (failed) throw failure;
  return result;
}

export async function sessionReport(
  service: SessionService,
  id: string,
  method: 'GET' | 'POST' | 'PUT' | 'DELETE',
  body: Record<string, unknown>,
  assertCurrent: () => void,
  isLiveOwner: () => boolean = () => false,
) {
  const file = draftPath(service, id);
  assertCurrent();
  const lock =
    method === 'PUT' || method === 'DELETE'
      ? await lockReportDraft(file)
      : undefined;
  if (lock && 'status' in lock) return lock;
  try {
    assertCurrent();
    if (lock && !isLiveOwner()) {
      const location = await service.getSessionLocation(id);
      if (location !== 'active' && location !== 'archived')
        return {
          status: 404,
          body: { code: 'session_not_found', error: 'Session not found' },
        };
    }
    lock?.assertHeld();
    const discard = method === 'DELETE' && body['discard'] === true;
    if (
      method === 'DELETE' &&
      'discard' in body &&
      (!discard || Object.keys(body).some((key) => key !== 'discard'))
    ) {
      return {
        status: 400,
        body: {
          code: 'invalid_report_request',
          error: 'Invalid report request',
        },
      };
    }
    const { assertReportDocument, renderReportHtml, ReportValidationError } =
      await import('@qwen-code/web-templates');
    const writeDraft = async (next: {
      revision: number;
      document: ReportDocumentV1 | null;
    }) => {
      assertCurrent();
      const temp = `${file}.${randomBytes(6).toString('hex')}.tmp`;
      const handle = await fs.promises.open(temp, 'wx', 0o600);
      try {
        try {
          await handle.writeFile(JSON.stringify(next));
          await handle.sync();
        } finally {
          await handle.close();
        }
        // Always replace the inode. A corrupt draft may be a hard link.
        await renameWithRetry(temp, file, 3, 50, (from, to) => {
          assertCurrent();
          isLiveOwner();
          lock?.assertHeld();
          return fs.promises.rename(from, to);
        });
      } catch (error) {
        await fs.promises.rm(temp, { force: true }).catch(() => {});
        throw error;
      }
      await removeReportDraftTemps(file, lock?.assertHeld);
      return { status: 200, body: next };
    };
    let current: Draft;
    try {
      current = await readDraft(file);
    } catch (err) {
      if (!discard || !(err instanceof DraftReadError) || !err.discardable)
        throw err;
      return await writeDraft({
        revision: nextRevision(err.revision),
        document: null,
      });
    }
    assertCurrent();
    if (discard) {
      await removeReportDraftTemps(file, lock?.assertHeld);
      if (current.revision === 0 && current.document === null)
        return { status: 200, body: { revision: 0, document: null } };
      return {
        status: 409,
        body: {
          code: 'report_revision_conflict',
          error: 'Report revision changed',
          revision: current.revision,
        },
      };
    }
    const replacementRequired = reportReplacementRequired(current.revision);
    if (method === 'GET')
      return current.document === undefined
        ? replacementRequired
        : { status: 200, body: current };
    const { expectedRevision } = body;
    if (
      typeof expectedRevision !== 'number' ||
      !Number.isSafeInteger(expectedRevision) ||
      expectedRevision < 0 ||
      Object.keys(body).some(
        (k) =>
          k !== 'expectedRevision' && !(method === 'PUT' && k === 'document'),
      )
    ) {
      return {
        status: 400,
        body: {
          code: 'invalid_report_request',
          error: 'Invalid report request',
        },
      };
    }
    if (expectedRevision !== current.revision)
      return {
        status: 409,
        body: {
          code: 'report_revision_conflict',
          error: 'Report revision changed',
          revision: current.revision,
        },
      };
    try {
      if (method === 'POST') {
        if (current.document === undefined) return replacementRequired;
        if (!current.document)
          return {
            status: 404,
            body: { code: 'report_not_found', error: 'No saved report' },
          };
        return {
          status: 200,
          body: {
            revision: current.revision,
            html: renderReportHtml(current.document),
          },
        };
      }
      const revision = nextRevision(current.revision);
      // Retain the counter even on DELETE so stale writers cannot match a recreated draft.
      const document =
        method === 'PUT'
          ? assertReportDocument({
              ...assertReportDocument(body['document']),
              revision,
            })
          : null;
      return await writeDraft({ revision, document });
    } catch (err) {
      if (!(err instanceof ReportValidationError)) throw err;
      return {
        status: err.code === 'capacity-exceeded' ? 413 : 400,
        body: { code: err.code, error: err.message },
      };
    }
  } finally {
    await lock?.release();
  }
}
