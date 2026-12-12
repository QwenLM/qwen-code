/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import type { FileHandle } from 'node:fs/promises';
import fsPromises from 'node:fs/promises';
import path from 'node:path';
import {
  atomicWriteFile,
  atomicWriteFileSync,
  type AtomicWriteFileOptions,
} from '../utils/atomicFileWrite.js';
import { openNoFollow, openSyncNoFollow } from '../utils/no-follow-open.js';
import type { AttributionSnapshot } from './commitAttribution.js';
import {
  acquireSessionArchiveWriteLock,
  assertSessionArchiveGeneration,
  type SessionArchiveReadIdentity,
} from './session-archive-write-fence.js';
import {
  SessionWriterUnavailableError,
  type SessionWriterLease,
} from './session-writer-lease.js';

export const SESSION_ATTRIBUTION_SIDECAR_SUFFIX = '.attribution.json';

/**
 * Upper bound on a single attribution sidecar file read into memory.
 * Legitimate snapshots stay well below a few hundred KiB; capping reads at
 * 16 MiB rejects corrupted or adversarial files before JSON.parse.
 */
export const MAX_ATTRIBUTION_SIDECAR_BYTES = 16 * 1024 * 1024;

const READ_CHUNK_BYTES = 64 * 1024;

export interface SessionAttributionSidecar {
  version: 1;
  updatedAt: string;
  snapshot: AttributionSnapshot;
}

export interface AttributionSidecarLegacyGeneration {
  readonly filePath: string;
  readonly value?: string | undefined;
  readonly readIdentity?: SessionArchiveReadIdentity;
}

export function sessionAttributionSidecarPath(
  chatsDir: string,
  sessionId: string,
): string {
  return path.join(
    chatsDir,
    `${sessionId}${SESSION_ATTRIBUTION_SIDECAR_SUFFIX}`,
  );
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isAttributionSnapshotObject(
  value: unknown,
): value is AttributionSnapshot {
  return isPlainObject(value) && value['type'] === 'attribution-snapshot';
}

function parseSessionAttributionSidecar(
  raw: string,
): SessionAttributionSidecar | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (!isPlainObject(parsed)) return undefined;
  const snapshot = parsed['snapshot'];
  if (parsed['version'] !== 1 || !isAttributionSnapshotObject(snapshot)) {
    return undefined;
  }
  const updatedAt =
    typeof parsed['updatedAt'] === 'string' ? parsed['updatedAt'] : '';
  return {
    version: 1,
    updatedAt,
    snapshot,
  };
}

function readBoundedBufferFromFdSync(
  fd: number,
  maxBytes: number,
): Buffer | undefined {
  const stat = fs.fstatSync(fd);
  if (!stat.isFile() || stat.size > maxBytes) {
    return undefined;
  }
  const chunks: Buffer[] = [];
  let totalBytes = 0;
  const chunkSize = Math.min(
    READ_CHUNK_BYTES,
    Math.max(1024, Math.min(stat.size + 1, maxBytes + 1)),
  );
  const scratch = Buffer.allocUnsafe(chunkSize);
  while (true) {
    const bytesRead = fs.readSync(fd, scratch, 0, scratch.length, null);
    if (bytesRead === 0) break;
    totalBytes += bytesRead;
    if (totalBytes > maxBytes) {
      return undefined;
    }
    chunks.push(Buffer.from(scratch.subarray(0, bytesRead)));
  }
  return Buffer.concat(chunks, totalBytes);
}

async function readBoundedBufferFromHandle(
  handle: FileHandle,
  maxBytes: number,
  signal?: AbortSignal,
): Promise<Buffer | undefined> {
  signal?.throwIfAborted();
  const stat = await handle.stat();
  signal?.throwIfAborted();
  if (!stat.isFile() || stat.size > maxBytes) {
    return undefined;
  }
  const chunks: Buffer[] = [];
  let totalBytes = 0;
  const chunkSize = Math.min(
    READ_CHUNK_BYTES,
    Math.max(1024, Math.min(stat.size + 1, maxBytes + 1)),
  );
  const scratch = Buffer.allocUnsafe(chunkSize);
  while (true) {
    signal?.throwIfAborted();
    const { bytesRead } = await handle.read(scratch, 0, scratch.length, null);
    signal?.throwIfAborted();
    if (bytesRead === 0) break;
    totalBytes += bytesRead;
    if (totalBytes > maxBytes) {
      return undefined;
    }
    chunks.push(Buffer.from(scratch.subarray(0, bytesRead)));
  }
  return Buffer.concat(chunks, totalBytes);
}

export function readSessionAttributionSidecar(
  filePath: string,
  options: { maxBytes?: number } = {},
): SessionAttributionSidecar | undefined {
  const maxBytes = options.maxBytes ?? MAX_ATTRIBUTION_SIDECAR_BYTES;
  let fd: number | undefined;
  let buf: Buffer | undefined;
  try {
    fd = openSyncNoFollow(filePath, { nonBlocking: true });
    buf = readBoundedBufferFromFdSync(fd, maxBytes);
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // Best-effort descriptor cleanup.
      }
    }
  }
  if (!buf) return undefined;
  return parseSessionAttributionSidecar(buf.toString('utf8'));
}

export async function readSessionAttributionSidecarAsync(
  filePath: string,
  options: { signal?: AbortSignal; maxBytes?: number } = {},
): Promise<SessionAttributionSidecar | undefined> {
  options.signal?.throwIfAborted();
  const maxBytes = options.maxBytes ?? MAX_ATTRIBUTION_SIDECAR_BYTES;
  let handle: FileHandle | undefined;
  let buf: Buffer | undefined;
  try {
    handle = await openNoFollow(filePath, { nonBlocking: true });
    buf = await readBoundedBufferFromHandle(handle, maxBytes, options.signal);
  } catch (error) {
    options.signal?.throwIfAborted();
    if (error instanceof Error && error.name === 'AbortError') {
      throw error;
    }
    return undefined;
  } finally {
    await handle?.close().catch(() => undefined);
  }
  if (!buf) return undefined;
  return parseSessionAttributionSidecar(buf.toString('utf8'));
}

// Per-path serialization keeps concurrent writes to the same sidecar ordered
// so an older snapshot cannot rename over a newer one.
const mutationQueue = new Map<string, Promise<void>>();

function enqueueAttributionMutation<T>(
  filePath: string,
  task: () => Promise<T>,
): Promise<T> {
  const key = path.resolve(filePath);
  const previous = mutationQueue.get(key) ?? Promise.resolve();
  const next = previous.then(task, task);
  const settled = next.then(
    () => undefined,
    () => undefined,
  );
  mutationQueue.set(key, settled);
  const cleanup = (): void => {
    if (mutationQueue.get(key) === settled) {
      mutationQueue.delete(key);
    }
  };
  void settled.then(cleanup, cleanup);
  return next;
}

export async function writeSessionAttributionSidecarAsync(
  filePath: string,
  snapshot: AttributionSnapshot,
  options?: { assertCanCommit?: AtomicWriteFileOptions['assertCanCommit'] },
): Promise<void> {
  const payload = `${JSON.stringify({
    version: 1,
    updatedAt: new Date().toISOString(),
    snapshot,
  } satisfies SessionAttributionSidecar)}\n`;
  return enqueueAttributionMutation(filePath, async () => {
    options?.assertCanCommit?.();
    await fsPromises.mkdir(path.dirname(filePath), { recursive: true });
    await atomicWriteFile(filePath, payload, {
      mode: 0o600,
      noFollow: true,
      assertCanCommit: options?.assertCanCommit,
    });
  });
}

export async function writeFencedSessionAttributionSidecar(
  sidecarPath: string,
  snapshot: AttributionSnapshot,
  lease?: SessionWriterLease,
  generation?: AttributionSidecarLegacyGeneration,
): Promise<void> {
  if (lease) {
    await lease.assertOwnedAndUnchanged();
    await writeSessionAttributionSidecarAsync(sidecarPath, snapshot, {
      assertCanCommit: () => {
        if (lease.isReleased) {
          throw new SessionWriterUnavailableError();
        }
      },
    });
    return;
  }
  if (!generation) {
    throw new SessionWriterUnavailableError();
  }
  const lock = await acquireSessionArchiveWriteLock(generation.filePath, {
    retryContention: true,
  });
  try {
    lock.assertHeld();
    assertSessionArchiveGeneration(
      generation.filePath,
      generation.value,
      generation.readIdentity,
    );
    await writeSessionAttributionSidecarAsync(sidecarPath, snapshot, {
      assertCanCommit: () => lock.assertHeld(),
    });
  } finally {
    await lock.release();
  }
}

export function removeSessionAttributionSidecar(filePath: string): void {
  try {
    fs.rmSync(filePath, { force: true });
  } catch {
    // Best-effort cleanup; the transcript is already gone.
  }
}

/**
 * Moves an attribution sidecar across archive or project states. A missing or
 * non-regular source is a no-op; EXDEV falls back to an fd-bound no-follow
 * read + atomic write before unlinking the source.
 */
export function moveSessionAttributionSidecar(from: string, to: string): void {
  let stats: fs.Stats | undefined;
  try {
    stats = fs.lstatSync(from, { throwIfNoEntry: false });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
  if (!stats?.isFile()) return;
  fs.mkdirSync(path.dirname(to), { recursive: true });
  try {
    fs.renameSync(from, to);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return;
    if (code !== 'EXDEV') throw error;
    let fd: number | undefined;
    let buf: Buffer | undefined;
    try {
      fd = openSyncNoFollow(from, { nonBlocking: true });
      buf = readBoundedBufferFromFdSync(fd, MAX_ATTRIBUTION_SIDECAR_BYTES);
    } finally {
      if (fd !== undefined) {
        try {
          fs.closeSync(fd);
        } catch {
          // Best-effort descriptor cleanup.
        }
      }
    }
    if (!buf) return;
    atomicWriteFileSync(to, buf, { mode: 0o600, noFollow: true });
    try {
      fs.unlinkSync(from);
    } catch (unlinkError) {
      try {
        fs.rmSync(to, { force: true });
      } catch {
        // Best-effort rollback of destination copy.
      }
      throw unlinkError;
    }
  }
}

export function extractLastLegacyAttributionSnapshot(
  messages: ReadonlyArray<{ subtype?: string; systemPayload?: unknown }>,
): AttributionSnapshot | undefined {
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i];
    if (
      msg.subtype === 'attribution_snapshot' &&
      isPlainObject(msg.systemPayload) &&
      'snapshot' in msg.systemPayload
    ) {
      const snapshot = msg.systemPayload['snapshot'];
      if (isPlainObject(snapshot)) {
        return snapshot as unknown as AttributionSnapshot;
      }
    }
  }
  return undefined;
}

export function resolveRestoredAttributionSnapshot(
  messages: ReadonlyArray<{ subtype?: string; systemPayload?: unknown }>,
  sidecarSnapshot?: unknown,
): AttributionSnapshot | undefined {
  if (isPlainObject(sidecarSnapshot)) {
    return sidecarSnapshot as unknown as AttributionSnapshot;
  }
  return extractLastLegacyAttributionSnapshot(messages);
}

export async function copyForkAttributionSidecar(params: {
  chatsDir: string;
  sourceSessionId: string;
  newSessionId: string;
  activeMessages: ReadonlyArray<{ subtype?: string; systemPayload?: unknown }>;
  atRecordId?: string;
  warn: (message: string) => void;
}): Promise<void> {
  const {
    chatsDir,
    sourceSessionId,
    newSessionId,
    activeMessages,
    atRecordId,
    warn,
  } = params;
  // A historical checkpoint fork must not inherit post-checkpoint edits from
  // the live HEAD sidecar; only HEAD forks copy the sidecar directly.
  const sourceSidecar =
    atRecordId === undefined
      ? await readSessionAttributionSidecarAsync(
          sessionAttributionSidecarPath(chatsDir, sourceSessionId),
        )
      : undefined;
  const snapshot =
    sourceSidecar?.snapshot ??
    extractLastLegacyAttributionSnapshot(activeMessages);
  if (!snapshot || !isAttributionSnapshotObject(snapshot)) {
    return;
  }
  try {
    await writeSessionAttributionSidecarAsync(
      sessionAttributionSidecarPath(chatsDir, newSessionId),
      snapshot,
    );
  } catch (error) {
    warn(
      `branch committed session=${newSessionId} but its attribution sidecar could not be copied from ${sourceSessionId}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}
