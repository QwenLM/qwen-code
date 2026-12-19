/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { SessionPrInfo } from '@qwen-code/acp-bridge/bridgeTypes';
import { canonicalSessionPrUrl } from '@qwen-code/qwen-code-core/services/session-pr-service.js';

/** A number identifies a PR only when it has one distinct canonical URL. */
export function indexSessionPrs(prs: readonly SessionPrInfo[] = []) {
  const byKey = new Map<string, SessionPrInfo>();
  for (const pr of prs) {
    const key = `${pr.number}\0${canonicalSessionPrUrl(pr.url)}`;
    byKey.set(key, pr);
  }
  const soleByNumber = new Map<number, SessionPrInfo | null>();
  for (const pr of byKey.values()) {
    soleByNumber.set(pr.number, soleByNumber.has(pr.number) ? null : pr);
  }
  return { byKey, soleByNumber };
}

type PrIndex = ReturnType<typeof indexSessionPrs>;

/** A different URL replaces a binding only for an unambiguous one-to-one rebind. */
export function unmatchedSessionPrs(candidates: PrIndex, preferred: PrIndex) {
  const unmatched: SessionPrInfo[] = [];
  for (const [key, pr] of candidates.byKey) {
    if (preferred.byKey.has(key)) continue;
    if (
      preferred.soleByNumber.get(pr.number) &&
      candidates.soleByNumber.get(pr.number)
    ) {
      continue;
    }
    unmatched.push(pr);
  }
  return unmatched;
}
