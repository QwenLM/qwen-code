/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as path from 'node:path';

export const PROCESS_LOG_MAX_BYTES = 50 * 1024 * 1024;
export const PROCESS_LOG_MAX_BACKUPS = 2;

/** Sequence numbers are permanent identities, not newest-first slots. */
export function getRotatedLogPath(filePath: string, sequence: number): string {
  const ext = path.extname(filePath);
  return `${filePath.slice(0, filePath.length - ext.length)}.${sequence}${ext}`;
}

function listBackups(
  filePath: string,
): Array<{ path: string; sequence: number }> {
  const { dir, name, ext } = path.parse(filePath);
  const prefix = `${name}.`;
  return fs
    .readdirSync(dir, { withFileTypes: true })
    .flatMap((entry) => {
      if (
        !entry.isFile() ||
        !entry.name.startsWith(prefix) ||
        !entry.name.endsWith(ext)
      )
        return [];
      const text = entry.name.slice(
        prefix.length,
        entry.name.length - ext.length,
      );
      const sequence = Number(text);
      return /^[1-9]\d*$/.test(text) && Number.isSafeInteger(sequence)
        ? [{ path: path.join(dir, entry.name), sequence }]
        : [];
    })
    .sort((a, b) => a.sequence - b.sequence);
}

/** Immutable backups in chronological order. Symlinks are not log fragments. */
export function getRotatedLogPaths(filePath: string): string[] {
  return listBackups(filePath).map((backup) => backup.path);
}

export interface LogWriter {
  write(line: string): void;
  close(): void;
}

/** A single process owns each run's writer; no cross-process lock is needed. */
export function createRotatingLogWriter(
  filePath: string,
  maxBytes = PROCESS_LOG_MAX_BYTES,
  maxBackups = PROCESS_LOG_MAX_BACKUPS,
): LogWriter {
  const marker = Buffer.from(' [log entry truncated]\n');
  if (
    !Number.isSafeInteger(maxBytes) ||
    maxBytes < marker.length ||
    !Number.isSafeInteger(maxBackups) ||
    maxBackups < 1
  ) {
    throw new RangeError('Invalid log rotation limits');
  }
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const existing = listBackups(filePath);
  const backups = existing.map((backup) => backup.path);
  let sequence = (existing.at(-1)?.sequence ?? 0) + 1;
  let fd: number | undefined;
  let size = 0;
  let closed = false;

  const closeFd = (): void => {
    const previous = fd;
    fd = undefined;
    if (previous !== undefined) fs.closeSync(previous);
  };
  const open = (): number => {
    if (fd === undefined) {
      fd = fs.openSync(filePath, 'a');
      try {
        size = fs.fstatSync(fd).size;
      } catch (error) {
        closeFd();
        throw error;
      }
    }
    return fd;
  };
  const prune = (): void => {
    while (backups.length > maxBackups) {
      fs.rmSync(backups[0]!, { force: true });
      backups.shift();
    }
  };
  open();

  return {
    write(line): void {
      if (closed) return;
      let bytes = Buffer.from(line);
      if (bytes.length > maxBytes) {
        let end = maxBytes - marker.length;
        // Do not split a UTF-8 code point when bounding an oversized entry.
        while ((bytes[end]! & 0xc0) === 0x80) end--;
        bytes = Buffer.concat([bytes.subarray(0, end), marker]);
      }
      try {
        open();
        // Finish a previous rotation's cleanup before accepting more bytes.
        // A failed open/prune can leave one extra backup and an empty active
        // file, but cannot keep creating fragments or exceed the byte budget.
        prune();
        if (size > 0 && size + bytes.length > maxBytes) {
          // One rename, no changes to existing backups. Close first for Windows.
          closeFd();
          const backup = getRotatedLogPath(filePath, sequence);
          fs.renameSync(filePath, backup);
          backups.push(backup);
          sequence++;
          open();
          prune();
        }
        let offset = 0;
        while (offset < bytes.length) {
          const written = fs.writeSync(
            open(),
            bytes,
            offset,
            bytes.length - offset,
          );
          if (written === 0) throw new Error('Log write made no progress');
          offset += written;
          size += written;
        }
      } catch {
        // Diagnostics are best effort. Reopen and inspect the real size on
        // the next event, rather than leaking descriptors or growing unbounded.
        try {
          closeFd();
        } catch {
          /* Best effort. */
        }
      }
    },
    close(): void {
      closed = true;
      closeFd();
    },
  };
}
