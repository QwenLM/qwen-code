/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { constants, lstat, mkdir, open, rename } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import type { AccessAuditRecord, AccessAuditSink } from './access-audit.js';
import { AuditActivity } from './audit-activity.js';

const MAX_LOG_BYTES = 10 * 1024 * 1024;
const MAX_PENDING_BYTES = 4 * 1024 * 1024;
const DRAIN_BUDGET_MS = 250;
const APPEND =
  constants.O_WRONLY |
  constants.O_APPEND |
  (constants.O_NOFOLLOW ?? 0) |
  (constants.O_NONBLOCK ?? 0);

async function checkFile(path: string) {
  const stat = await lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
    return undefined;
  });
  if (stat && (!stat.isFile() || stat.nlink !== 1)) {
    throw new Error('Expected a regular, unlinked audit file');
  }
  return stat;
}

async function ensureRealDirectory(
  path: string,
  stopped: () => boolean,
): Promise<boolean> {
  if (stopped()) return false;
  try {
    const existing = await lstat(path);
    if (!existing.isDirectory() || existing.isSymbolicLink()) {
      throw new Error(`${path} is not a real directory`);
    }
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  if (stopped()) return false;
  await mkdir(path, { recursive: true, mode: 0o700 });
  if (stopped()) return false;
  const created = await lstat(path);
  if (!created.isDirectory() || created.isSymbolicLink()) {
    throw new Error(`${path} is not a real directory`);
  }
  return true;
}

async function append(path: string, line: string, bytes: number) {
  const previous = await checkFile(path);
  const create = constants.O_CREAT | constants.O_EXCL;
  const file = await open(path, previous ? APPEND : APPEND | create, 0o600);
  try {
    const stat = await file.stat();
    if (
      !stat.isFile() ||
      stat.nlink !== 1 ||
      (previous && (stat.dev !== previous.dev || stat.ino !== previous.ino))
    ) {
      throw new Error('Unsafe audit file');
    }
    if (process.platform !== 'win32' && (stat.mode & 0o7777) !== 0o600) {
      await file.chmod(0o600);
    }
    if (stat.size + bytes <= MAX_LOG_BYTES) {
      await file.writeFile(line);
      return;
    }
  } finally {
    await file.close();
  }

  const backup = `${path}.1`;
  try {
    await checkFile(backup);
  } catch {
    const foreign = `${backup}.foreign`;
    try {
      await rename(backup, foreign);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        // Backup disappeared between check and move; rotation can proceed.
      } else {
        await rename(backup, `${foreign}-${Date.now()}`);
      }
    }
  }
  await rename(path, backup);
  const fresh = await open(path, APPEND | create, 0o600);
  try {
    await fresh.writeFile(line);
  } finally {
    await fresh.close();
  }
}

export function accessAuditPathForDaemonLog(daemonLogPath: string): string {
  if (!daemonLogPath) return '';
  const logDirectory = dirname(daemonLogPath);
  const runName = basename(logDirectory);
  const parent = dirname(logDirectory);
  if (basename(parent) === 'runs' && runName.startsWith('run-')) {
    return join(dirname(parent), 'audits', runName, 'audit.log');
  }
  return join(logDirectory, 'audit.log');
}

function boundedDrain(promise: Promise<void>): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<boolean>((resolve) => {
    timer = setTimeout(() => resolve(false), DRAIN_BUDGET_MS);
    timer.unref();
  });
  return Promise.race([
    promise.then(
      () => true,
      () => true,
    ),
    deadline,
  ]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

export function createAccessAuditSink(
  daemonLogPath: string,
  options: {
    maxPendingBytes?: number;
    stderr?: (message: string) => void;
  } = {},
): AccessAuditSink {
  const auditPath = accessAuditPathForDaemonLog(daemonLogPath);
  const directory = auditPath ? dirname(auditPath) : dirname(daemonLogPath);
  const maxPendingBytes = options.maxPendingBytes ?? MAX_PENDING_BYTES;
  let pending = Promise.resolve();
  let pendingRecords = 0;
  let pendingBytes = 0;
  let droppedRecords = 0;
  let droppedBytes = 0;
  let nextWarning = 0;
  let accepting = Boolean(auditPath);
  let initialized = false;
  let abandoned = false;
  let closePromise: Promise<void> | undefined;
  const recent: AccessAuditRecord[] = [];
  const activity = new AuditActivity();

  function drop(
    bytes: number,
    reason: string,
    {
      records = 1,
      forceWarning = false,
    }: {
      records?: number;
      forceWarning?: boolean;
    } = {},
  ) {
    droppedRecords += records;
    droppedBytes += bytes;
    const now = Date.now();
    if (!forceWarning && now < nextWarning) return;
    nextWarning = now + 60_000;
    try {
      options.stderr?.(
        `qwen serve: access audit ${reason}; dropped ${droppedRecords} records (${droppedBytes} bytes)`,
      );
    } catch {
      // A failing diagnostic must not interrupt a request or poison the queue.
    }
  }

  function write(record: AccessAuditRecord) {
    if (!accepting) return;
    activity.observe(record);
    recent.push(record);
    if (recent.length > 500) recent.shift();
    const line = `${JSON.stringify(record)}\n`;
    const bytes = Buffer.byteLength(line);
    if (pendingBytes + bytes > maxPendingBytes || bytes > MAX_LOG_BYTES) {
      drop(bytes, 'queue overflow');
      return;
    }
    pendingRecords++;
    pendingBytes += bytes;
    pending = pending.then(async () => {
      if (abandoned) return;
      try {
        if (!initialized) {
          if (basename(dirname(directory)) === 'audits') {
            if (
              !(await ensureRealDirectory(dirname(directory), () => abandoned))
            ) {
              return;
            }
          }
          if (!(await ensureRealDirectory(directory, () => abandoned))) {
            return;
          }
          initialized = true;
        }
        if (abandoned) return;
        await append(auditPath, line, bytes);
      } catch (error) {
        initialized = false;
        if (!abandoned) {
          drop(bytes, `write failed: ${String(error)}`);
        }
      } finally {
        if (!abandoned) {
          pendingRecords--;
          pendingBytes -= bytes;
        }
      }
    });
  }

  return {
    activity,
    write,
    close() {
      accepting = false;
      closePromise ??= boundedDrain(pending).then((drained) => {
        if (!drained && pendingRecords > 0) {
          abandoned = true;
          const lostRecords = pendingRecords;
          const lostBytes = pendingBytes;
          pendingRecords = 0;
          pendingBytes = 0;
          drop(lostBytes, 'close timed out', {
            records: lostRecords,
            forceWarning: true,
          });
        }
      });
      return closePromise;
    },
    recent: () => recent.slice().reverse(),
    getPath: () => auditPath,
    getStatus: () => ({
      droppedRecords,
    }),
  };
}
