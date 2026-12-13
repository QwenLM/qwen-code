/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { SessionPrInfo } from '@qwen-code/acp-bridge/bridgeTypes';
import { canonicalSessionPrUrl } from '@qwen-code/qwen-code-core/services/session-pr-service.js';

/** Count distinct PRs, not spelling variants of the same URL. */
export function indexSessionPrs(prs: readonly SessionPrInfo[] = []) {
  const byKey = new Map<string, SessionPrInfo>();
  const counts = new Map<number, number>();
  for (const pr of prs) {
    const key = `${pr.number}\0${canonicalSessionPrUrl(pr.url)}`;
    if (!byKey.has(key)) {
      counts.set(pr.number, (counts.get(pr.number) ?? 0) + 1);
    }
    byKey.set(key, pr);
  }
  return { byKey, counts };
}

type PrIndex = ReturnType<typeof indexSessionPrs>;

/** A different URL replaces a binding only for an unambiguous one-to-one rebind. */
export function unmatchedSessionPrs(candidates: PrIndex, preferred: PrIndex) {
  const unmatched: SessionPrInfo[] = [];
  for (const [key, pr] of candidates.byKey) {
    if (preferred.byKey.has(key)) continue;
    if (
      preferred.counts.get(pr.number) === 1 &&
      candidates.counts.get(pr.number) === 1
    ) {
      continue;
    }
    unmatched.push(pr);
  }
  return unmatched;
}
