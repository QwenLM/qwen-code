/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import * as path from 'node:path';
import { atomicWriteFileSync } from '../utils/atomicFileWrite.js';
import { openSyncNoFollow } from '../utils/no-follow-open.js';
import { isSubpath } from '../utils/paths.js';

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
  /**
   * Storage anchor (`config.storage.getProjectRoot()`) when distinct from
   * `cwd`, e.g. sessions launched in a workspace subdirectory via
   * `workingDir` / `initialCwd`.
   */
  projectRoot?: string;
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

export function readSessionCwdSidecar(
  filePath: string,
): SessionCwdSidecar | undefined {
  let raw: string;
  let fd: number | undefined;
  try {
    fd = openSyncNoFollow(filePath, { nonBlocking: true });
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size > MAX_SESSION_CWD_SIDECAR_BYTES) {
      return undefined;
    }
    raw = fs.readFileSync(fd, 'utf8');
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
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (typeof parsed !== 'object' || parsed === null) return undefined;
  const record = parsed as Record<string, unknown>;
  const cwd = typeof record['cwd'] === 'string' ? record['cwd'].trim() : '';
  if (
    record['version'] !== 1 ||
    cwd.length === 0 ||
    cwd.includes('\0') ||
    !path.isAbsolute(cwd)
  ) {
    return undefined;
  }
  const rawProjectRoot = record['projectRoot'];
  if (rawProjectRoot !== undefined) {
    const projectRoot =
      typeof rawProjectRoot === 'string' ? rawProjectRoot.trim() : '';
    if (
      projectRoot.length === 0 ||
      projectRoot.includes('\0') ||
      !path.isAbsolute(projectRoot)
    ) {
      return undefined;
    }
    return { version: 1, cwd, projectRoot };
  }
  return { version: 1, cwd };
}

/**
 * Checks whether a persisted cwd sidecar anchors `recordCwd` to the project
 * identified by `projectHash`. Accepts an exact match on the sidecar's `cwd`
 * or a `recordCwd` contained under the sidecar's project anchor
 * (`sidecar.projectRoot ?? sidecar.cwd`, covering both in-place subdirectory
 * relocation and `/cd` back to the workspace root) while rejecting
 * cross-workspace collisions and unanchored subdirectory sidecars.
 */
export function cwdSidecarMatchesProject(
  sidecar: SessionCwdSidecar | undefined,
  recordCwd: string,
  projectHash: string,
  hashOf: (dir: string) => string,
): boolean {
  if (!sidecar) return false;
  const anchor = sidecar.projectRoot ?? sidecar.cwd;
  if (hashOf(anchor) !== projectHash) return false;
  if (hashOf(sidecar.cwd) === hashOf(recordCwd)) return true;
  if (!path.isAbsolute(recordCwd)) return false;
  const resolvedAnchor = path.resolve(anchor);
  const resolvedRecord = path.resolve(recordCwd);
  if (isSubpath(resolvedAnchor, resolvedRecord)) return true;
  try {
    const realRoot = fs.realpathSync(anchor);
    if (realRoot !== resolvedAnchor) {
      return isSubpath(realRoot, resolvedRecord);
    }
  } catch {
    // Non-existent project root falls back to lexical check above.
  }
  return false;
}

/** Best-effort: a failed marker write must not fail transcript persistence. */
export function writeSessionCwdSidecar(
  filePath: string,
  cwd: string,
  projectRoot?: string,
): boolean {
  const normalized = cwd.trim();
  if (
    normalized.length === 0 ||
    normalized.includes('\0') ||
    !path.isAbsolute(normalized)
  )
    return false;
  let normalizedProjectRoot: string | undefined;
  if (projectRoot !== undefined) {
    const trimmed = projectRoot.trim();
    if (
      trimmed.length === 0 ||
      trimmed.includes('\0') ||
      !path.isAbsolute(trimmed)
    )
      return false;
    if (trimmed !== normalized) {
      normalizedProjectRoot = trimmed;
    }
  }
  try {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    const payload: SessionCwdSidecar = normalizedProjectRoot
      ? { version: 1, cwd: normalized, projectRoot: normalizedProjectRoot }
      : { version: 1, cwd: normalized };
    atomicWriteFileSync(filePath, `${JSON.stringify(payload, null, 2)}\n`, {
      mode: 0o600,
      noFollow: true,
    });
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
    source.projectRoot,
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
