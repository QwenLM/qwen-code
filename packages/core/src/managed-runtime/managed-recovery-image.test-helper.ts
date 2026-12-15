/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { LocalManagedSessionAuthority } from './managed-session-authority.js';

const SKIPPED_FIELDS = new Set([
  'journal',
  'resources',
  'checkpointHistory',
  'eventInterner',
  'recentDeltas',
  'queue',
  'now',
]);

/** Every field of the authority's state, in a comparable form. */
export function authorityFingerprint(
  authority: LocalManagedSessionAuthority,
): unknown {
  const walk = (value: unknown): unknown => {
    if (value instanceof Map)
      return [
        'Map',
        [...value].map(([key, entry]) => [walk(key), walk(entry)]),
      ];
    if (value instanceof Set) return ['Set', [...value].map(walk)];
    if (Array.isArray(value)) return value.map(walk);
    if (typeof value === 'function' || value instanceof Promise) return null;
    if (value !== null && typeof value === 'object') {
      return Object.fromEntries(
        Object.keys(value)
          .sort()
          .map((key) => [key, walk((value as Record<string, unknown>)[key])]),
      );
    }
    return value;
  };
  return Object.fromEntries(
    Object.entries(authority)
      .filter(([key]) => !SKIPPED_FIELDS.has(key))
      .map(([key, value]) => [key, walk(value)]),
  );
}
