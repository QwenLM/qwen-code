/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import { closeSync, fstatSync, lstatSync, readSync, unlinkSync } from 'node:fs';
import { openSyncNoFollow } from '@qwen-code/qwen-code-core/noFollowOpen';
import {
  isValidBookmarkTurnId,
  MAX_SESSION_BOOKMARKS,
  MAX_SESSION_BOOKMARKS_SIDECAR_BYTES,
  sessionBookmarksSidecarPathForTranscript,
  type PersistedSessionBookmark,
} from '@qwen-code/qwen-code-core/services/session-bookmarks-sidecar.js';
import { z } from 'zod';

export const bookmarkFeature = 'session_bookmarks_v1';

export const portableBookmarksSchema = z
  .array(
    z
      .object({
        turnId: z.string().refine(isValidBookmarkTurnId),
        createdAt: z.string(),
      })
      .strict(),
  )
  .max(MAX_SESSION_BOOKMARKS)
  .refine(
    (bookmarks) =>
      new Set(bookmarks.map(({ turnId }) => turnId)).size ===
        bookmarks.length &&
      Buffer.byteLength(bookmarkContent(bookmarks)) <=
        MAX_SESSION_BOOKMARKS_SIDECAR_BYTES,
  );

const sidecar = z
  .object({
    version: z.literal(1),
    bookmarks: portableBookmarksSchema,
  })
  .strict();

export function bookmarkContent(
  bookmarks: readonly PersistedSessionBookmark[],
) {
  return JSON.stringify({ version: 1, bookmarks });
}

export function bookmarkVersion(
  bookmarks: readonly PersistedSessionBookmark[],
) {
  return bookmarks.length
    ? createHash('sha256').update(bookmarkContent(bookmarks)).digest('hex')
    : undefined;
}

export function readPortableBookmarks(transcriptPath: string): {
  bookmarks: PersistedSessionBookmark[];
  version?: string;
} {
  const file = sessionBookmarksSidecarPathForTranscript(transcriptPath);
  let fd: number;
  try {
    fd = openSyncNoFollow(file, { nonBlocking: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT')
      return { bookmarks: [] };
    throw error;
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > MAX_SESSION_BOOKMARKS_SIDECAR_BYTES)
      throw new Error('Cannot read session bookmarks.');
    const data = Buffer.alloc(stat.size + 1);
    let read = 0;
    while (read < data.length) {
      const count = readSync(fd, data, read, data.length - read, null);
      if (!count) break;
      read += count;
    }
    if (read !== stat.size)
      throw new Error('Session bookmarks changed while reading.');
    const text = new TextDecoder('utf-8', { fatal: true }).decode(
      data.subarray(0, read),
    );
    const { bookmarks } = sidecar.parse(JSON.parse(text));
    return { bookmarks, version: bookmarkVersion(bookmarks) };
  } finally {
    closeSync(fd);
  }
}

export function bookmarksMatchVersion(
  transcript: string,
  version: string | undefined,
) {
  try {
    return readPortableBookmarks(transcript).version === version;
  } catch {
    return false;
  }
}

export interface BookmarkIdentity {
  dev: number;
  ino: number;
  version: string;
}

export function rollbackPublishedBookmarks(
  transcript: string,
  expected: BookmarkIdentity,
  unpublishedTranscript?: Pick<BookmarkIdentity, 'dev' | 'ino'>,
) {
  if (!bookmarksMatchVersion(transcript, expected.version)) return;
  const file = sessionBookmarksSidecarPathForTranscript(transcript);
  const info = lstatSync(file, { throwIfNoEntry: false });
  if (!info?.isFile() || info.dev !== expected.dev || info.ino !== expected.ino)
    return;
  const current = lstatSync(transcript, { throwIfNoEntry: false });
  if (
    current &&
    (!unpublishedTranscript ||
      (current.dev === unpublishedTranscript.dev &&
        current.ino === unpublishedTranscript.ino))
  )
    return;
  unlinkSync(file);
}
