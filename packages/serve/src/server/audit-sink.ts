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
  await checkFile(backup);
  await rename(path, backup);
  const fresh = await open(path, APPEND | create, 0o600);
  try {
    await fresh.writeFile(line);
  } finally {
    await fresh.close();
  }
}

function auditPathForDaemonLog(daemonLogPath: string): string {
  if (!daemonLogPath) return '';
  const logDirectory = dirname(daemonLogPath);
  const runName = basename(logDirectory);
  const parent = dirname(logDirectory);
  if (basename(parent) === 'runs' && runName.startsWith('run-')) {
    return join(dirname(parent), 'audits', runName, 'audit.log');
  }
  return join(logDirectory, 'audit.log');
}

export function createAccessAuditSink(
  daemonLogPath: string,
  options: {
    maxPendingBytes?: number;
    stderr?: (message: string) => void;
  } = {},
): AccessAuditSink {
  const auditPath = auditPathForDaemonLog(daemonLogPath);
  const directory = auditPath ? dirname(auditPath) : dirname(daemonLogPath);
  const maxPendingBytes = options.maxPendingBytes ?? MAX_PENDING_BYTES;
  let pending = Promise.resolve();
  let pendingBytes = 0;
  let droppedRecords = 0;
  let droppedBytes = 0;
  let nextWarning = 0;
  let accepting = Boolean(auditPath);
  let initialized = false;
  const recent: AccessAuditRecord[] = [];
  const activity = new AuditActivity();

  function drop(bytes: number, reason: string) {
    droppedRecords++;
    droppedBytes += bytes;
    const now = Date.now();
    if (now < nextWarning) return;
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
    pendingBytes += bytes;
    pending = pending.then(async () => {
      try {
        if (!initialized) {
          await mkdir(directory, { recursive: true, mode: 0o700 });
          initialized = true;
        }
        await append(auditPath, line, bytes);
      } catch (error) {
        initialized = false;
        drop(bytes, `write failed: ${String(error)}`);
      } finally {
        pendingBytes -= bytes;
      }
    });
  }

  return {
    activity,
    write,
    flush: () => pending,
    close() {
      accepting = false;
      return pending;
    },
    recent: () => recent.slice().reverse(),
    getPath: () => auditPath,
    getStatus: () => ({
      path: auditPath,
      health: !auditPath || droppedRecords ? 'degraded' : 'ok',
      droppedRecords,
      droppedBytes,
      pendingBytes,
    }),
  };
}
