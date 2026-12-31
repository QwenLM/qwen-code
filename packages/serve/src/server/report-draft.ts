/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { createDebugLogger } from '@qwen-code/qwen-code-core/utils/debugLogger.js';
import { SessionMoveError } from '@qwen-code/qwen-code-core/services/session-errors.js';
import {
  lockDraft,
  reportDirectory,
  reportDraftPath,
} from '@qwen-code/qwen-code-core/services/session-report-storage.js';
import path from 'node:path';
import { openNoFollowWithParentIdentity } from '@qwen-code/qwen-code-core/noFollowOpen';
import type { SessionService } from '@qwen-code/qwen-code-core/services/sessionService.js';
import { atomicWriteFile } from '@qwen-code/qwen-code-core/atomicFileWrite';
import type { ReportDocumentV1 } from '@qwen-code/web-templates';

function draftPath(service: SessionService, id: string) {
  return reportDraftPath(
    path.dirname(service.getChatsDirForArchiveState('active')),
    id,
  );
}

export async function checkReportMove(
  source: SessionService,
  target: SessionService,
  id: string,
) {
  const from = draftPath(source, id);
  const to = draftPath(target, id);
  if (from === to) return;
  if (reportDirectory(to) && fs.lstatSync(to, { throwIfNoEntry: false }))
    throw new SessionMoveError(id, 'target_exists');
  if (!reportDirectory(from) || !fs.lstatSync(from, { throwIfNoEntry: false }))
    return;
  const draft = await readDraft(from).catch(() => {
    throw new SessionMoveError(id, 'artifact_snapshot');
  });
  if (draft.document !== null)
    throw new SessionMoveError(id, 'artifact_snapshot');
  return draft.revision;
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
  const staged: Array<{
    entry: (typeof entries)[number];
    sourceStat: fs.Stats;
    targetStat: fs.Stats;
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
      if (!reportDirectory(file))
        await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
      locks.push(await lockDraft(file));
    }
    for (const entry of entries) {
      const revision = await checkReportMove(source, target, entry.id);
      if (!revision) continue;
      assertReady();
      const sourceStat = fs.lstatSync(entry.from);
      const fd = fs.openSync(entry.to, 'wx', 0o600);
      try {
        staged.push({ entry, sourceStat, targetStat: fs.fstatSync(fd) });
        fs.writeFileSync(fd, JSON.stringify({ revision, document: null }));
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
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
        if (actual?.dev === expected.dev && actual.ino === expected.ino)
          fs.unlinkSync(file);
      }
    } finally {
      await Promise.all(locks.map((lock) => lock.release()));
    }
  }
}

interface Draft {
  revision: number;
  // null is a deletion; undefined is a saved but non-renderable v1 draft.
  document: ReportDocumentV1 | null | undefined;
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
    if (err.code !== 'ENOENT') throw new Error('Cannot open saved report');
  });
  if (!handle) return { revision: 0, document: null };
  try {
    const stat = await handle.stat();
    if (
      !stat.isFile() ||
      stat.nlink !== 1 ||
      stat.size > REPORT_LIMITS.maxDraftBytes + 128
    )
      throw new Error('Invalid report file');
    const raw = await handle.readFile('utf8');
    const saved = JSON.parse(raw) as Draft;
    const { revision, document } = saved;
    if (
      Object.keys(saved).length !== 2 ||
      !Number.isSafeInteger(revision) ||
      revision < 1 ||
      (document !== null && document?.revision !== revision)
    )
      throw new Error('Invalid report revision');
    if (document !== null) {
      try {
        assertReportDocument(document);
      } catch (err) {
        if (
          !(err instanceof ReportValidationError) ||
          err.code !== 'invalid-field'
        )
          throw err;
        if (
          Buffer.byteLength(JSON.stringify(document)) >
          REPORT_LIMITS.maxDraftBytes
        )
          throw err;
        assertReportDocument(
          legacyProbe(raw, REPORT_LIMITS.maxTextCharacters).document,
        );
        return { revision, document: undefined };
      }
    }
    return { revision, document };
  } catch {
    throw new Error('Cannot read saved report');
  } finally {
    await handle.close();
  }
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

export async function withSavedReport<T extends object>(
  service: SessionService,
  id: string,
  handoff: (document: ReportDocumentV1 | undefined, revision: number) => T,
  onDiscard?: (result: T) => void,
) {
  const file = draftPath(service, id);
  if (!reportDirectory(file)) return;
  const lock = await lockDraft(file);
  let result: T | undefined;
  try {
    const { document, revision } = await readDraft(file);
    lock.assertHeld();
    if (document !== null) result = handoff(document, revision);
  } finally {
    await lock.release().catch(() => {
      if (!result || !('delivery' in result)) {
        if (result) onDiscard?.(result);
        throw new Error('Draft lock release failed');
      }
      createDebugLogger('REPORT').warn(
        'Draft lock release failed after publication handoff',
      );
    });
  }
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
  let lock: Awaited<ReturnType<typeof lockDraft>> | undefined;
  if (method === 'PUT' || method === 'DELETE') {
    if (!reportDirectory(file)) {
      assertCurrent();
      await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
    }
    lock = await lockDraft(file);
  }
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
    const { assertReportDocument, renderReportHtml, ReportValidationError } =
      await import('@qwen-code/web-templates');
    const current = await readDraft(file);
    assertCurrent();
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
      const revision = current.revision + 1;
      if (!Number.isSafeInteger(revision))
        throw new Error('Report revision exhausted');
      // Retain the counter even on DELETE so stale writers cannot match a recreated draft.
      const document =
        method === 'PUT'
          ? assertReportDocument({
              ...assertReportDocument(body['document']),
              revision,
            })
          : null;
      const next = { revision, document };
      assertCurrent();
      await atomicWriteFile(file, JSON.stringify(next), {
        mode: 0o600,
        forceMode: true,
        noFollow: true,
        assertCanCommit() {
          assertCurrent();
          lock?.assertHeld();
        },
      });
      return { status: 200, body: next };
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
