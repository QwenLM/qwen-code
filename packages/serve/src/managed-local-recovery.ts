/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  lstatSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { currentPidNamespace } from './daemon-discovery.js';
import { processStartTime } from './daemon-identity.js';

const RECOVERY_STAMP_PATTERN = /^[a-f0-9]{64}$/u;
const MARKER_LOCK_NAME = '.adopted-runtime.lock';
const MARKER_LOCK_STALE_MS = 30_000;
const FOREIGN_NAMESPACE_LOCK_STALE_MS = 5 * 60_000;

class MarkerLockBusyError extends Error {}

let cachedProcessStartedAt: number | undefined;

function localProcessStartedAt(): number {
  if (cachedProcessStartedAt === undefined) {
    cachedProcessStartedAt = Math.round(
      (process.platform === 'win32'
        ? undefined
        : processStartTime(process.pid)) ??
        Date.now() - Math.round(process.uptime() * 1000),
    );
  }
  return cachedProcessStartedAt;
}

function currentNamespaceToken(): string {
  return encodeURIComponent(currentPidNamespace() ?? 'local');
}

function newMarkerLockToken(): string {
  return `${process.pid}:${localProcessStartedAt()}:${currentNamespaceToken()}:${randomUUID()}`;
}

function markerLockOwnerAlive(content: string): boolean {
  const parts = content.split(':');
  const owner = Number(parts[0]);
  if (!Number.isInteger(owner) || owner <= 0) return false;
  if (parts.length >= 4 && parts[2] !== currentNamespaceToken()) {
    // A PID from another namespace cannot be verified safely here; age is
    // handled by markerLockIsStale before this check.
    return true;
  }
  const startedAt =
    parts.length >= 3 && /^\d+$/u.test(parts[1] ?? '')
      ? Number(parts[1])
      : undefined;
  if (owner === process.pid) {
    return (
      startedAt === undefined ||
      Math.abs(startedAt - localProcessStartedAt()) <= 5000
    );
  }
  if (startedAt !== undefined) {
    try {
      const output = execFileSync(
        'ps',
        ['-p', String(owner), '-o', 'stat=,lstart='],
        {
          encoding: 'utf8',
          timeout: 1000,
          stdio: ['ignore', 'pipe', 'ignore'],
          env: { ...process.env, LC_ALL: 'C', LANG: 'C' },
        },
      ).trim();
      if (!output) return false;
      const match = /^(\S+)\s+(.+)$/u.exec(output);
      if (match) {
        if (match[1]?.startsWith('Z')) return false;
        const actualStartedAt = Date.parse(match[2] ?? '');
        if (!Number.isNaN(actualStartedAt)) {
          return Math.abs(actualStartedAt - startedAt) <= 5000;
        }
      }
    } catch {
      // Fall through to the signal probe when ps is unavailable.
    }
  }
  try {
    process.kill(owner, 0);
    return true;
  } catch (probe) {
    return (probe as NodeJS.ErrnoException).code !== 'ESRCH';
  }
}

function markerLockIsStale(content: string, mtimeMs: number): boolean {
  const owner = Number(content.split(':')[0]);
  if (!Number.isInteger(owner) || owner <= 0) {
    return Date.now() - mtimeMs > MARKER_LOCK_STALE_MS;
  }
  const parts = content.split(':');
  if (parts.length >= 4 && parts[2] !== currentNamespaceToken()) {
    return Date.now() - mtimeMs > FOREIGN_NAMESPACE_LOCK_STALE_MS;
  }
  return !markerLockOwnerAlive(content);
}

function acquireMarkerLockSync(marker: string): () => void {
  const lock = path.join(path.dirname(marker), MARKER_LOCK_NAME);
  const token = newMarkerLockToken();
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      writeFileSync(lock, token, { flag: 'wx', mode: 0o600 });
      let released = false;
      return () => {
        if (released) return;
        released = true;
        try {
          if (readFileSync(lock, 'utf8') === token) unlinkSync(lock);
        } catch {
          // Best-effort release; a replaced or vanished lock is inactive.
        }
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      if (attempt > 0)
        throw new MarkerLockBusyError(
          'Managed runtime adoption marker is busy.',
        );
      let observed: string | undefined;
      let stale = false;
      try {
        observed = readFileSync(lock, 'utf8');
        stale = markerLockIsStale(observed, lstatSync(lock).mtimeMs);
      } catch {
        // A lock that vanished between checks can be retried below.
      }
      if (!stale)
        throw new MarkerLockBusyError(
          'Managed runtime adoption marker is busy.',
        );
      const reclaimLock = `${lock}.reclaim`;
      const reclaimToken = newMarkerLockToken();
      try {
        writeFileSync(reclaimLock, reclaimToken, { flag: 'wx', mode: 0o600 });
      } catch (reclaimError) {
        if ((reclaimError as NodeJS.ErrnoException).code !== 'EEXIST') {
          throw reclaimError;
        }
        let reclaimStale = false;
        try {
          const observedReclaim = readFileSync(reclaimLock, 'utf8');
          reclaimStale = markerLockIsStale(
            observedReclaim,
            lstatSync(reclaimLock).mtimeMs,
          );
        } catch {
          // Another owner may have released the reclaim lock.
        }
        if (!reclaimStale)
          throw new MarkerLockBusyError(
            'Managed runtime adoption marker is busy.',
          );
        try {
          unlinkSync(reclaimLock);
        } catch {
          // Another owner may have removed the stale reclaim lock.
        }
        continue;
      }
      try {
        try {
          if (readFileSync(lock, 'utf8') !== observed) {
            throw new MarkerLockBusyError(
              'Managed runtime adoption marker is busy.',
            );
          }
          unlinkSync(lock);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
          throw error;
        }
      } finally {
        try {
          if (readFileSync(reclaimLock, 'utf8') === reclaimToken) {
            unlinkSync(reclaimLock);
          }
        } catch {
          // Best-effort release of the reclaim lock.
        }
      }
    }
  }
  throw new MarkerLockBusyError('Managed runtime adoption marker is busy.');
}

export async function withManagedAdoptionMarkerLock<T>(
  marker: string,
  run: () => Promise<T>,
): Promise<T> {
  const deadline = Date.now() + 2000;
  for (;;) {
    let release: (() => void) | undefined;
    try {
      release = acquireMarkerLockSync(marker);
    } catch (error) {
      if (!(error instanceof MarkerLockBusyError) || Date.now() >= deadline)
        throw error;
      await new Promise((resolve) => setTimeout(resolve, 25));
      continue;
    }
    try {
      return await run();
    } finally {
      release();
    }
  }
}

export interface ManagedAdoptionMarkerRollback {
  path: string;
  content: string;
  previousContent: string | null;
}

export interface ManagedRecoveryHandoff {
  stamp: string;
  adoptionMarker?: ManagedAdoptionMarkerRollback;
}

function invalidContext(): Error {
  return new Error('Invalid Managed recovery context');
}

function readAbsolutePath(value: unknown): string {
  if (
    typeof value !== 'string' ||
    !path.isAbsolute(value) ||
    value.includes('\0')
  )
    throw invalidContext();
  return value;
}

export function encodeManagedRecoveryHandoff(
  handoff: ManagedRecoveryHandoff,
): string {
  if (!RECOVERY_STAMP_PATTERN.test(handoff.stamp)) throw invalidContext();
  if (!handoff.adoptionMarker) return handoff.stamp;
  readAbsolutePath(handoff.adoptionMarker.path);
  readAbsolutePath(handoff.adoptionMarker.content);
  if (handoff.adoptionMarker.previousContent !== null)
    readAbsolutePath(handoff.adoptionMarker.previousContent);
  return JSON.stringify({
    stamp: handoff.stamp,
    adoptionMarker: handoff.adoptionMarker,
  });
}

export function parseManagedRecoveryHandoff(
  value: string,
): ManagedRecoveryHandoff {
  if (RECOVERY_STAMP_PATTERN.test(value)) return { stamp: value };
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    throw invalidContext();
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))
    throw invalidContext();
  const record = parsed as Record<string, unknown>;
  if (
    typeof record['stamp'] !== 'string' ||
    !RECOVERY_STAMP_PATTERN.test(record['stamp'])
  )
    throw invalidContext();
  const rawMarker = record['adoptionMarker'];
  if (rawMarker === undefined) return { stamp: record['stamp'] };
  if (!rawMarker || typeof rawMarker !== 'object' || Array.isArray(rawMarker))
    throw invalidContext();
  const marker = rawMarker as Record<string, unknown>;
  const previous = marker['previousContent'];
  return {
    stamp: record['stamp'],
    adoptionMarker: {
      path: readAbsolutePath(marker['path']),
      content: readAbsolutePath(marker['content']),
      previousContent: previous === null ? null : readAbsolutePath(previous),
    },
  };
}

export function rollbackManagedAdoptionMarker(
  change: ManagedAdoptionMarkerRollback,
): void {
  const deadline = Date.now() + 1000;
  let release: (() => void) | undefined;
  for (;;) {
    try {
      release = acquireMarkerLockSync(change.path);
      break;
    } catch (error) {
      if (!(error instanceof MarkerLockBusyError) || Date.now() >= deadline) {
        throw error;
      }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
    }
  }
  try {
    let info;
    try {
      info = lstatSync(change.path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        if (change.previousContent === null) return;
        throw new Error(
          'Managed runtime adoption marker is missing before rollback.',
        );
      }
      throw error;
    }
    if (
      !info.isFile() ||
      info.uid !== process.getuid?.() ||
      (info.mode & 0o077) !== 0 ||
      readFileSync(change.path, 'utf8') !== change.content
    ) {
      throw new Error(
        'Managed runtime adoption marker changed before rollback.',
      );
    }
    if (change.previousContent === null) {
      unlinkSync(change.path);
      return;
    }
    const temporary = path.join(
      path.dirname(change.path),
      `.adopted-runtime.${process.pid}.${randomUUID()}.tmp`,
    );
    try {
      writeFileSync(temporary, change.previousContent, {
        flag: 'wx',
        mode: 0o600,
      });
      renameSync(temporary, change.path);
    } finally {
      try {
        unlinkSync(temporary);
      } catch {
        // Renamed away on success; nothing to clean up.
      }
    }
  } finally {
    release();
  }
}
