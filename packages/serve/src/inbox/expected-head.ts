/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { InboxCaseStore } from './case-store.js';

export type ExpectedHeadStatus =
  | 'current'
  | 'mismatch'
  | 'unavailable'
  | 'not_allowed';

export interface LivePrAttentionHead {
  id: string;
  headSha?: string;
  version?: string;
}

export function inboxExpectedHeadCurrent(
  store: InboxCaseStore,
  inbox: { livePrAttention?: () => readonly LivePrAttentionHead[] },
  caseId: string,
  expectedHead: string,
): ExpectedHeadStatus {
  try {
    if (!store.canAutoCancel(caseId)) return 'not_allowed';
    const currentCase = store.get(caseId).case;
    if (!currentCase.eventRefs.length) return 'unavailable';
    const refVersions = new Map(
      currentCase.eventRefs.map((ref) => [ref.id, ref.version]),
    );
    const heads: Array<string | undefined> = [];
    for (const p of inbox.livePrAttention?.() ?? []) {
      if (!refVersions.has(p.id)) continue;
      // Defer while the case still references an older event version so ingest
      // updates it in place instead of cancelling a stale case and spawning a
      // duplicate for the newer head.
      if (p.version !== undefined && p.version !== refVersions.get(p.id)) {
        return 'unavailable';
      }
      heads.push(p.headSha);
    }
    if (!heads.length) return 'unavailable';
    for (const head of heads) {
      if (head === undefined) return 'unavailable';
      if (head !== expectedHead) return 'mismatch';
    }
    return 'current';
  } catch {
    return 'unavailable';
  }
}
