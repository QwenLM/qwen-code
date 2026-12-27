/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import type { FileHandle } from 'node:fs/promises';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import { withSessionArchiveWriteLockSync } from './session-archive-write-fence.js';
import { atomicWriteFileSync } from '../utils/atomicFileWrite.js';
import { openNoFollow, openSyncNoFollow } from '../utils/no-follow-open.js';

export const SESSION_RECENCY_SUFFIX = '.recency.json';
const MAX_RECENCY_BYTES = 4096;

interface SessionRecency {
  version: 1;
  recencyAt: string;
  turnId?: string;
}

export interface SessionRecencyReadOptions {
  signal?: AbortSignal;
  allowSidecarWrite?: boolean;
  /** Called when the lookup path reads an existing, valid sidecar. */
  onSidecarRead?: () => void;
  /** Called only when fallback initialization returns a readable sidecar. */
  onSidecarWrite?: () => void;
  /** Called when an existing sidecar is persistently unreadable (bad JSON, empty, oversized, non-regular, or POSIX symlink). */
  onSidecarUnreadable?: () => void;
  /** Called when sidecar lookup failed with a transient/unclassified I/O error (e.g. EMFILE, EACCES). */
  onTransientReadError?: () => void;
}

export type SessionRecencyReadOutcome =
  | { kind: 'valid'; value: string }
  | { kind: 'missing' }
  | { kind: 'unreadable' }
  | { kind: 'error' };

export async function finalizeSessionRecencyFallback(
  lookup: Exclude<SessionRecencyReadOutcome, { kind: 'valid' }>,
  startTime: string | undefined,
  lastPromptAt: string | undefined,
  options: SessionRecencyReadOptions,
  initialize: (
    fallback: string,
  ) => string | undefined | Promise<string | undefined>,
): Promise<string | undefined> {
  const time = Math.max(
    Date.parse(startTime ?? '') || 0,
    Date.parse(lastPromptAt ?? '') || 0,
  );
  if (time <= 0) return undefined;
  const fallback = new Date(time).toISOString();
  if (lookup.kind === 'unreadable') {
    options.onSidecarUnreadable?.();
    return fallback;
  }
  if (options.allowSidecarWrite === false) {
    if (lookup.kind === 'error') options.onTransientReadError?.();
    return fallback;
  }
  const init = await initialize(fallback);
  if (init !== undefined) {
    options.onSidecarWrite?.();
    return init;
  }
  if (lookup.kind === 'error') options.onTransientReadError?.();
  return fallback;
}

export function sessionRecencyPath(
  chatsDir: string,
  sessionId: string,
): string {
  return path.join(chatsDir, `${sessionId}${SESSION_RECENCY_SUFFIX}`);
}

function isRecencyTimestamp(value: unknown): value is string {
  if (typeof value !== 'string' || value.length !== 24) return false;
  const time = Date.parse(value);
  return Number.isFinite(time) && new Date(time).toISOString() === value;
}

function parseRecency(raw: string): SessionRecency | undefined {
  try {
    const value: unknown = JSON.parse(raw);
    if (typeof value !== 'object' || value === null) return undefined;
    const record = value as Record<string, unknown>;
    if (
      record['version'] !== 1 ||
      !isRecencyTimestamp(record['recencyAt']) ||
      (record['turnId'] !== undefined && typeof record['turnId'] !== 'string')
    )
      return undefined;
    return {
      version: 1,
      recencyAt: record['recencyAt'],
      ...(typeof record['turnId'] === 'string'
        ? { turnId: record['turnId'] }
        : {}),
    };
  } catch {
    return undefined;
  }
}

function readRecency(filePath: string): SessionRecency | undefined {
  let fd: number | undefined;
  try {
    fd = openSyncNoFollow(filePath, { nonBlocking: true });
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size > MAX_RECENCY_BYTES) return undefined;
    return parseRecency(fs.readFileSync(fd, 'utf8'));
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

export function readSessionRecency(filePath: string): string | undefined {
  return readRecency(filePath)?.recencyAt;
}

export async function readSessionRecencyOutcomeAsync(
  filePath: string,
  { signal }: { signal?: AbortSignal } = {},
): Promise<SessionRecencyReadOutcome> {
  signal?.throwIfAborted();
  let handle: FileHandle | undefined;
  let closed = false;
  const closeHandle = () => {
    if (handle !== undefined && !closed) {
      closed = true;
      handle.close().catch(() => {
        // A close failure cannot make already validated data unsafe to return.
      });
    }
  };
  // Node's FileHandle.read does not honour an AbortSignal, so race the whole
  // operation against the signal and close the handle on abort to release the
  // libuv threadpool slot promptly. The abandoned read's rejection is swallowed.
  const work = (async (): Promise<SessionRecencyReadOutcome> => {
    handle = await openNoFollow(filePath, { nonBlocking: true });
    if (signal?.aborted) {
      closeHandle();
      signal.throwIfAborted();
    }
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size <= 0 || stat.size > MAX_RECENCY_BYTES)
      return { kind: 'unreadable' };
    const buffer = Buffer.allocUnsafe(MAX_RECENCY_BYTES + 1);
    let totalRead = 0;
    while (totalRead <= MAX_RECENCY_BYTES) {
      const { bytesRead } = await handle.read({
        buffer,
        offset: totalRead,
        length: buffer.length - totalRead,
        position: totalRead,
      });
      if (signal?.aborted) {
        closeHandle();
        signal.throwIfAborted();
      }
      if (bytesRead === 0) break;
      totalRead += bytesRead;
      if (totalRead === stat.size) break;
    }
    if (totalRead === 0 || totalRead > MAX_RECENCY_BYTES)
      return { kind: 'unreadable' };
    const parsed = parseRecency(buffer.toString('utf8', 0, totalRead));
    return parsed
      ? { kind: 'valid', value: parsed.recencyAt }
      : { kind: 'unreadable' };
  })();
  work.catch(() => {
    // Swallow the abandoned operation's rejection after an abort/close.
  });
  let onAbort: (() => void) | undefined;
  const abortPromise = signal
    ? new Promise<never>((_resolve, reject) => {
        onAbort = () => {
          closeHandle();
          reject(signal?.reason);
        };
        signal.addEventListener('abort', onAbort, { once: true });
      })
    : null;
  try {
    return await (abortPromise ? Promise.race([work, abortPromise]) : work);
  } catch (error) {
    if (signal?.aborted) signal.throwIfAborted();
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return { kind: 'missing' };
    // On platforms without O_NOFOLLOW, openNoFollow also uses ELOOP for a
    // concurrent identity swap — keep that classified as a transient error so
    // an atomic replace is never pinned as unreadable.
    if (
      code === 'EISDIR' ||
      code === 'ENXIO' ||
      (code === 'ELOOP' && typeof fs.constants?.O_NOFOLLOW === 'number')
    ) {
      return { kind: 'unreadable' };
    }
    return { kind: 'error' };
  } finally {
    if (onAbort && signal) signal.removeEventListener('abort', onAbort);
    closeHandle();
  }
}

export async function readSessionRecencyAsync(
  filePath: string,
  options: { signal?: AbortSignal } = {},
): Promise<string | undefined> {
  const outcome = await readSessionRecencyOutcomeAsync(filePath, options);
  return outcome.kind === 'valid' ? outcome.value : undefined;
}

function publishRecency(
  temporary: string,
  filePath: string,
): string | undefined {
  try {
    fs.linkSync(temporary, filePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  }
  return readSessionRecency(filePath);
}

/**
 * Identity of a transcript that a fallback timestamp will be derived from.
 * Capture it before that read: {@link stageTranscriptRecency} fences on it.
 */
export async function captureTranscriptIdentity(
  transcript: string,
): Promise<fs.Stats | undefined> {
  const stats = await fs.promises.lstat(transcript).catch(() => undefined);
  return stats?.isFile() && stats.size ? stats : undefined;
}

export async function stageTranscriptRecency(
  filePath: string,
  timestamp: string,
  transcript: string,
  activeTranscript: string,
  observed: fs.Stats | undefined,
  signal?: AbortSignal,
): Promise<string | undefined> {
  signal?.throwIfAborted();
  if (!observed) return undefined;
  return stageSessionRecency(
    filePath,
    timestamp,
    (commit) =>
      withSessionArchiveWriteLockSync(activeTranscript, () => {
        const current = fs.lstatSync(transcript, { throwIfNoEntry: false });
        if (
          !current?.isFile() ||
          !current.size ||
          current.ino !== observed.ino ||
          current.dev !== observed.dev
        ) {
          return undefined;
        }
        return commit();
      }),
    signal,
  );
}

/** Flush a private file before entering the synchronous archive fence. */
export async function stageSessionRecency(
  filePath: string,
  timestamp: string,
  publish: (commit: () => string | undefined) => string | undefined,
  signal?: AbortSignal,
): Promise<string | undefined> {
  if (!isRecencyTimestamp(timestamp)) return undefined;
  const temporary = `${filePath}.${randomUUID()}.tmp`;
  let handle: FileHandle | undefined;
  try {
    handle = await fs.promises.open(temporary, 'wx', 0o600);
    await handle.writeFile(
      JSON.stringify({ version: 1, recencyAt: timestamp }),
    );
    await handle.sync();
    signal?.throwIfAborted();
    return publish(() => publishRecency(temporary, filePath));
  } catch {
    signal?.throwIfAborted();
    return undefined;
  } finally {
    if (handle) {
      await handle.close().catch(() => {});
      await fs.promises.unlink(temporary).catch(() => {});
    }
  }
}

/** A legacy read must never overwrite a concurrent writer's new-turn stamp. */
export function initializeSessionRecency(
  filePath: string,
  timestamp: string,
): string | undefined {
  if (!isRecencyTimestamp(timestamp)) return undefined;
  const existing = readSessionRecency(filePath);
  if (existing !== undefined) return existing;
  const temporary = `${filePath}.${randomUUID()}.tmp`;
  try {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    atomicWriteFileSync(
      temporary,
      JSON.stringify({ version: 1, recencyAt: timestamp }),
      { mode: 0o600, noFollow: true },
    );
    return publishRecency(temporary, filePath);
  } catch {
    return undefined;
  } finally {
    try {
      fs.rmSync(temporary, { force: true });
    } catch {
      /* best effort */
    }
  }
}

export function recordSessionRecency(
  filePath: string,
  turnId: string,
  now = Date.now(),
): string | undefined {
  if (!turnId || turnId.length > 1024 || !Number.isFinite(now))
    return undefined;
  try {
    const current = new Date(now).toISOString();
    if (!isRecencyTimestamp(current)) return undefined;
    const previous = readRecency(filePath);
    if (previous?.turnId === turnId) return previous.recencyAt;
    const previousTime = Date.parse(previous?.recencyAt ?? '');
    const next = new Date(
      Math.max(now, Number.isFinite(previousTime) ? previousTime + 1 : now),
    ).toISOString();
    const recencyAt = isRecencyTimestamp(next) ? next : current;
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    atomicWriteFileSync(
      filePath,
      JSON.stringify({ version: 1, recencyAt, turnId }),
      { mode: 0o600, noFollow: true },
    );
    return recencyAt;
  } catch {
    return undefined;
  }
}
