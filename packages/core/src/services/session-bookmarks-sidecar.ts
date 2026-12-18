/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import * as path from 'node:path';
import { atomicWriteFileSync } from '../utils/atomicFileWrite.js';
import { openSyncNoFollow } from '../utils/no-follow-open.js';

export interface PersistedSessionBookmark {
  turnId: string;
  createdAt: string;
}

export interface SessionTranscriptTurnBookmark {
  turnId: string;
  ordinal: number;
  label: string;
  timestamp?: string;
  createdAt: string;
}

export interface SessionBookmarksSidecar {
  version: 1;
  bookmarks: PersistedSessionBookmark[];
}

export const SESSION_BOOKMARKS_SIDECAR_SUFFIX = '.bookmarks.json';
export const MAX_SESSION_BOOKMARKS = 500;
export const MAX_SESSION_BOOKMARKS_SIDECAR_BYTES = 256 * 1024;
export const MAX_BOOKMARK_TURN_ID_LENGTH = 200;

export class SessionBookmarkLimitError extends Error {
  readonly maxBookmarks: number;

  constructor(maxBookmarks = MAX_SESSION_BOOKMARKS) {
    super(`Session bookmark limit of ${maxBookmarks} reached`);
    this.name = 'SessionBookmarkLimitError';
    this.maxBookmarks = maxBookmarks;
  }
}

export function isValidBookmarkTurnId(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.trim().length > 0 &&
    value.length <= MAX_BOOKMARK_TURN_ID_LENGTH
  );
}

export function sessionBookmarksSidecarPath(
  chatsDir: string,
  sessionId: string,
): string {
  return path.join(chatsDir, `${sessionId}${SESSION_BOOKMARKS_SIDECAR_SUFFIX}`);
}

export function sessionBookmarksSidecarPathForTranscript(
  transcriptPath: string,
): string {
  const suffix = '.jsonl';
  const base = transcriptPath.endsWith(suffix)
    ? transcriptPath.slice(0, -suffix.length)
    : transcriptPath;
  return `${base}${SESSION_BOOKMARKS_SIDECAR_SUFFIX}`;
}

function parseSessionBookmarksSidecar(raw: string): PersistedSessionBookmark[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return [];
  }
  const record = parsed as Record<string, unknown>;
  if (record['version'] !== 1 || !Array.isArray(record['bookmarks'])) {
    return [];
  }
  const seen = new Set<string>();
  const bookmarks: PersistedSessionBookmark[] = [];
  for (const item of record['bookmarks']) {
    if (bookmarks.length >= MAX_SESSION_BOOKMARKS) break;
    if (typeof item !== 'object' || item === null || Array.isArray(item)) {
      continue;
    }
    const entry = item as Record<string, unknown>;
    const turnId = entry['turnId'];
    const createdAt = entry['createdAt'];
    if (
      !isValidBookmarkTurnId(turnId) ||
      typeof createdAt !== 'string' ||
      seen.has(turnId)
    ) {
      continue;
    }
    seen.add(turnId);
    bookmarks.push({ turnId, createdAt });
  }
  return bookmarks;
}

export function readSessionBookmarksSidecar(
  filePath: string,
): PersistedSessionBookmark[] {
  let raw: string;
  let fd: number | undefined;
  try {
    fd = openSyncNoFollow(filePath, { nonBlocking: true });
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size > MAX_SESSION_BOOKMARKS_SIDECAR_BYTES) {
      return [];
    }
    raw = fs.readFileSync(fd, 'utf8');
  } catch {
    return [];
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // Best-effort descriptor cleanup.
      }
    }
  }
  return parseSessionBookmarksSidecar(raw);
}

export function readSessionBookmarksForTranscript(
  transcriptFilePath: string,
  sessionId: string,
): PersistedSessionBookmark[] {
  return readSessionBookmarksSidecar(
    sessionBookmarksSidecarPath(path.dirname(transcriptFilePath), sessionId),
  );
}

export function writeSessionBookmarksSidecar(
  filePath: string,
  bookmarks: readonly PersistedSessionBookmark[],
): void {
  const seen = new Set<string>();
  const normalized: PersistedSessionBookmark[] = [];
  for (const item of bookmarks) {
    if (normalized.length >= MAX_SESSION_BOOKMARKS) break;
    if (!isValidBookmarkTurnId(item.turnId) || seen.has(item.turnId)) continue;
    seen.add(item.turnId);
    normalized.push({ turnId: item.turnId, createdAt: item.createdAt });
  }
  if (normalized.length === 0) {
    removeSessionBookmarksSidecar(filePath);
    return;
  }
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  atomicWriteFileSync(
    filePath,
    `${JSON.stringify(
      {
        version: 1,
        bookmarks: normalized,
      } satisfies SessionBookmarksSidecar,
      null,
      2,
    )}\n`,
    { mode: 0o600, noFollow: true },
  );
}

export function addSessionBookmark(
  filePath: string,
  turnId: string,
  options: {
    createdAt?: string;
    validTurnIds?: ReadonlySet<string>;
  } = {},
): PersistedSessionBookmark[] {
  if (!isValidBookmarkTurnId(turnId)) {
    throw new Error('Invalid bookmark turn id');
  }
  const rawExisting = readSessionBookmarksSidecar(filePath);
  const existing = options.validTurnIds
    ? rawExisting.filter((entry) => options.validTurnIds!.has(entry.turnId))
    : rawExisting;
  const pruned = existing.length !== rawExisting.length;
  if (existing.some((entry) => entry.turnId === turnId)) {
    if (pruned) writeSessionBookmarksSidecar(filePath, existing);
    return existing;
  }
  if (existing.length >= MAX_SESSION_BOOKMARKS) {
    throw new SessionBookmarkLimitError(MAX_SESSION_BOOKMARKS);
  }
  const createdAt = options.createdAt ?? new Date().toISOString();
  const next = [...existing, { turnId, createdAt }];
  writeSessionBookmarksSidecar(filePath, next);
  return next;
}

export function removeSessionBookmark(
  filePath: string,
  turnId: string,
  options: {
    validTurnIds?: ReadonlySet<string>;
  } = {},
): PersistedSessionBookmark[] {
  const rawExisting = readSessionBookmarksSidecar(filePath);
  const existing = options.validTurnIds
    ? rawExisting.filter((entry) => options.validTurnIds!.has(entry.turnId))
    : rawExisting;
  const next = existing.filter((entry) => entry.turnId !== turnId);
  if (next.length !== rawExisting.length) {
    writeSessionBookmarksSidecar(filePath, next);
  }
  return next;
}

export function removeSessionBookmarksSidecar(filePath: string): void {
  try {
    fs.rmSync(filePath, { force: true });
  } catch {
    // Best-effort cleanup.
  }
}

export function moveSessionBookmarksSidecar(from: string, to: string): void {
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
      if (!stat.isFile() || stat.size > MAX_SESSION_BOOKMARKS_SIDECAR_BYTES) {
        return;
      }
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

export function moveSessionBookmarksForSession(
  fromDir: string,
  toDir: string,
  sessionId: string,
): void {
  moveSessionBookmarksSidecar(
    sessionBookmarksSidecarPath(fromDir, sessionId),
    sessionBookmarksSidecarPath(toDir, sessionId),
  );
}

export function reconcileSessionBookmarksSidecar(
  keptDir: string,
  droppedDir: string,
  sessionId: string,
): void {
  const keptPath = sessionBookmarksSidecarPath(keptDir, sessionId);
  const droppedPath = sessionBookmarksSidecarPath(droppedDir, sessionId);
  if (fs.existsSync(keptPath)) {
    removeSessionBookmarksSidecar(droppedPath);
  } else {
    moveSessionBookmarksSidecar(droppedPath, keptPath);
  }
}
