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

function compareStorageOrderFields(
  mtimeA: number,
  nameA: string,
  mtimeB: number,
  nameB: string,
): number {
  return mtimeB - mtimeA || nameA.localeCompare(nameB);
}

export function compareSessionStorageOrder(
  a: { mtime: number; name: string },
  b: { mtime: number; name: string },
): number {
  return compareStorageOrderFields(a.mtime, a.name, b.mtime, b.name);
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

/**
 * Applies the scan-cap tie-group safety rules, canonical storage ordering, and
 * cursor filtering to entries returned by `scanCatalogWithRust`.
 *
 * Returns `undefined` so the caller delegates to the authoritative JS path when
 * any of these holds:
 * - the helper truncated without returning the boundary peek entry;
 * - a non-composite cap cut falls inside an equal-mtime tie group where Rust's
 *   ASCII order can diverge from JS `localeCompare`;
 * - truncation leaves zero surviving post-cursor entries (the caller's
 *   post-loop guard handles partial fills that cannot reach the requested page
 *   size before exhausting `maxFiles`).
 */
export function prepareRustCatalogEntries<
  T extends { mtimeMs: number; name: string },
>(
  rawEntries: T[],
  options: {
    maxFiles: number;
    bound: { mtime: number; name?: string } | undefined;
    truncated: boolean;
  },
): { entries: T[]; truncatedBeyondCap: boolean } | undefined {
  const { maxFiles, bound, truncated } = options;
  let entries = rawEntries;
  let truncatedBeyondCap = truncated;

  if (entries.length <= maxFiles && truncated) {
    // Defensive fail-closed if the helper truncated without returning the
    // boundary peek entry.
    return undefined;
  }

  entries.sort((a, b) =>
    compareStorageOrderFields(a.mtimeMs, a.name, b.mtimeMs, b.name),
  );

  if (entries.length > maxFiles) {
    const tailMtime = entries[maxFiles]!.mtimeMs;
    if (bound?.name !== undefined) {
      // Composite-cursor boundary groups span pre-cursor entries that consume
      // Rust's cap budget. Trim any split equal-mtime tail group (including the
      // cursor's own group if the cap cut landed inside it) so Rust's ASCII cap
      // cut can never hide entries that localeCompare orders earlier; if the
      // surviving complete groups cannot fill the requested page, the empty or
      // post-loop guard delegates to JS.
      if (entries[maxFiles - 1]!.mtimeMs === tailMtime) {
        entries = entries.filter((entry) => entry.mtimeMs > tailMtime);
      } else {
        entries = entries.slice(0, maxFiles);
      }
      truncatedBeyondCap = true;
    } else {
      if (entries[maxFiles - 1]!.mtimeMs === tailMtime) {
        // The cap cut falls inside an equal-mtime tie group where Rust's byte
        // order ('B' < 'a') can diverge from JS `localeCompare` ('a' < 'B')
        // and cause cursor pagination to skip entries. Delegate to JS.
        return undefined;
      }
      entries = entries.slice(0, maxFiles);
      truncatedBeyondCap = true;
    }
  }

  if (bound !== undefined) {
    entries = entries.filter((entry) =>
      isAfterSessionCursor({ mtime: entry.mtimeMs, name: entry.name }, bound),
    );
    if (truncatedBeyondCap && entries.length === 0) {
      return undefined;
    }
  }

  return { entries, truncatedBeyondCap };
}
