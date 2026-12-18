/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import * as path from 'node:path';
import { atomicWriteFileSync } from '../utils/atomicFileWrite.js';
import { openSyncNoFollow } from '../utils/no-follow-open.js';

/**
 * Durable evidence of a session's current working directory, stored beside
 * the transcript at `<chatsDir>/<sessionId>.cwd.json`. The transcript's
 * latest record carries the cwd too, but `/cd` relocates the session without
 * appending a record, and a large final record can hide its `cwd` from a
 * bounded tail read. This marker is written when a recorder first lands a
 * record and refreshed on every working-directory relocation, so a cold
 * reader can tell a stationary plain session from one whose checkout moved
 * without trusting the creation record.
 */
export interface SessionCwdSidecar {
  version: 1;
  cwd: string;
}

export const SESSION_CWD_SIDECAR_SUFFIX = '.cwd.json';
export const MAX_SESSION_CWD_SIDECAR_BYTES = 16 * 1024;

export function sessionCwdSidecarPath(
  chatsDir: string,
  sessionId: string,
): string {
  return path.join(chatsDir, `${sessionId}${SESSION_CWD_SIDECAR_SUFFIX}`);
}

export function sessionCwdSidecarPathForTranscript(
  transcriptPath: string,
): string {
  const suffix = '.jsonl';
  const base = transcriptPath.endsWith(suffix)
    ? transcriptPath.slice(0, -suffix.length)
    : transcriptPath;
  return `${base}${SESSION_CWD_SIDECAR_SUFFIX}`;
}

export type SessionCwdSidecarReadResult =
  | { status: 'found'; sidecar: SessionCwdSidecar }
  | { status: 'absent' }
  | { status: 'unreadable' };

export function readSessionCwdSidecarWithStatus(
  filePath: string,
): SessionCwdSidecarReadResult {
  let raw: string;
  let fd: number | undefined;
  try {
    fd = openSyncNoFollow(filePath, { nonBlocking: true });
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size > MAX_SESSION_CWD_SIDECAR_BYTES) {
      return { status: 'unreadable' };
    }
    raw = fs.readFileSync(fd, 'utf8');
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === 'ENOENT' || code === 'ENOTDIR'
      ? { status: 'absent' }
      : { status: 'unreadable' };
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // Best-effort descriptor cleanup.
      }
    }
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { status: 'unreadable' };
  }
  if (typeof parsed !== 'object' || parsed === null) {
    return { status: 'unreadable' };
  }
  const record = parsed as Record<string, unknown>;
  const cwd = typeof record['cwd'] === 'string' ? record['cwd'].trim() : '';
  if (record['version'] !== 1 || cwd.length === 0 || !path.isAbsolute(cwd)) {
    return { status: 'unreadable' };
  }
  return { status: 'found', sidecar: { version: 1, cwd } };
}

export function readSessionCwdSidecar(
  filePath: string,
): SessionCwdSidecar | undefined {
  const result = readSessionCwdSidecarWithStatus(filePath);
  return result.status === 'found' ? result.sidecar : undefined;
}

/** Best-effort: a failed marker write must not fail transcript persistence. */
export function writeSessionCwdSidecar(filePath: string, cwd: string): boolean {
  const normalized = cwd.trim();
  if (normalized.length === 0 || !path.isAbsolute(normalized)) return false;
  try {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    atomicWriteFileSync(
      filePath,
      `${JSON.stringify(
        { version: 1, cwd: normalized } satisfies SessionCwdSidecar,
        null,
        2,
      )}\n`,
      { mode: 0o600, noFollow: true },
    );
    return true;
  } catch {
    return false;
  }
}

export function copySessionCwdSidecar(
  chatsDir: string,
  sourceSessionId: string,
  targetSessionId: string,
): boolean {
  const source = readSessionCwdSidecar(
    sessionCwdSidecarPath(chatsDir, sourceSessionId),
  );
  if (!source) return true;
  return writeSessionCwdSidecar(
    sessionCwdSidecarPath(chatsDir, targetSessionId),
    source.cwd,
  );
}

export function removeSessionCwdSidecar(filePath: string): void {
  try {
    fs.rmSync(filePath, { force: true });
  } catch {
    // Best-effort cleanup; the transcript is already gone.
  }
}

export function moveSessionCwdSidecar(
  from: string,
  to: string,
  rewriteCwd?: string,
): void {
  if (rewriteCwd !== undefined) {
    removeSessionCwdSidecar(from);
    if (!writeSessionCwdSidecar(to, rewriteCwd)) {
      throw new Error(`Failed to write cwd sidecar ${to}`);
    }
    return;
  }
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
    let raw: string;
    let fd: number | undefined;
    try {
      fd = openSyncNoFollow(from, { nonBlocking: true });
      const stat = fs.fstatSync(fd);
      if (!stat.isFile() || stat.size > MAX_SESSION_CWD_SIDECAR_BYTES) return;
      raw = fs.readFileSync(fd, 'utf8');
    } catch {
      return;
    } finally {
      if (fd !== undefined) {
        try {
          fs.closeSync(fd);
        } catch {
          // Best-effort descriptor cleanup.
        }
      }
    }
    atomicWriteFileSync(to, raw, { mode: 0o600, noFollow: true });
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
