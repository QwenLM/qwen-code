/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

const SESSION_CURSOR_SEPARATOR = '|';

export const SESSION_FILE_PATTERN = /^[0-9a-fA-F-]{32,36}\.jsonl$/;
const SESSION_CATALOG_FILENAME_PATTERN =
  /^([0-9a-fA-F-]{32,36})\.(?:jsonl|title\.json)$/;

/** Extracts the session id from a catalog-relevant `.jsonl` or `.title.json` filename. */
export function extractSessionCatalogIdFromFilename(
  filename: string,
): string | undefined {
  return SESSION_CATALOG_FILENAME_PATTERN.exec(filename)?.[1];
}

/** Encodes the total-order position of the last item on a page. */
export function formatSessionCursor(mtime: number, name: string): string {
  return `${mtime}${SESSION_CURSOR_SEPARATOR}${name}`;
}

/**
 * Decodes a pagination cursor into a position in the listSessions order.
 *
 * A bare number is the legacy mtime-only cursor; `"<mtime>|<name>"` also pins
 * the position inside a group of files that share an mtime, which a timestamp
 * alone cannot do.
 */
export function parseSessionCursor(cursor: number | string): {
  mtime: number;
  name?: string;
} {
  if (typeof cursor === 'number') return { mtime: cursor };
  const separator = cursor.indexOf(SESSION_CURSOR_SEPARATOR);
  if (separator === -1) return { mtime: Number(cursor) };
  return {
    mtime: Number(cursor.slice(0, separator)),
    name: cursor.slice(separator + 1),
  };
}

export function compareSessionStorageOrder(
  a: { mtime: number; name: string },
  b: { mtime: number; name: string },
): number {
  return b.mtime - a.mtime || a.name.localeCompare(b.name);
}

export function isAfterSessionCursor(
  entry: { mtime: number; name: string },
  bound: { mtime: number; name?: string },
): boolean {
  if (bound.name === undefined) return entry.mtime < bound.mtime;
  return entry.mtime !== bound.mtime
    ? entry.mtime < bound.mtime
    : entry.name.localeCompare(bound.name) > 0;
}
