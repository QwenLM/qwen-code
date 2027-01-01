/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { posix } from 'node:path';

export const MAX_METADATA_ENTRIES = 20_000;
export const MAX_METADATA_DEPTH = 32;

export function fitsMetadata(
  entries: ReadonlySet<string>,
  objects: number,
  ref?: string,
): boolean {
  // A loose object can create both a fan-out directory and a file.
  let needed = 2 * objects;
  if (ref) {
    // logs/<ref> has one more directory than the loose ref itself.
    if (ref.split('/').length > MAX_METADATA_DEPTH) return false;
    for (const file of [ref, `logs/${ref}`]) {
      for (let p = file; p !== '.' && !entries.has(p); p = posix.dirname(p))
        needed++;
    }
    if (objects && !entries.has('logs/HEAD')) needed++;
  }
  return entries.size + needed <= MAX_METADATA_ENTRIES;
}
