/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  DaemonSessionContextUsageItemOptions,
  DaemonSessionContextUsageMessagesOptions,
} from './context-usage-types.js';

export function contextUsageItemQuery(
  opts: DaemonSessionContextUsageItemOptions,
): URLSearchParams {
  const params = new URLSearchParams({ category: opts.category });
  if (opts.itemKey !== undefined) params.set('itemKey', opts.itemKey);
  if (opts.part !== undefined) params.set('part', opts.part);
  if (opts.maxBytes !== undefined)
    params.set('maxBytes', String(opts.maxBytes));
  if (opts.snapshotRevision !== undefined) {
    params.set('snapshotRevision', opts.snapshotRevision);
  }
  return params;
}

export function contextUsageMessagesQuery(
  opts: DaemonSessionContextUsageMessagesOptions,
): string {
  const params = new URLSearchParams();
  if (opts.offset !== undefined) params.set('offset', String(opts.offset));
  if (opts.limit !== undefined) params.set('limit', String(opts.limit));
  if (opts.sort !== undefined) params.set('sort', opts.sort);
  if (opts.filter !== undefined) params.set('filter', opts.filter);
  const encoded = params.toString();
  return encoded ? `?${encoded}` : '';
}
