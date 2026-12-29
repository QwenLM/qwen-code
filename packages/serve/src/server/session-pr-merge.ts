/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { SessionPrInfo } from '@qwen-code/acp-bridge/bridgeTypes';
import { indexSessionPrs } from '@qwen-code/qwen-code-core/services/session-pr-index.js';

export { indexSessionPrs };

type PrIndex = ReturnType<typeof indexSessionPrs<SessionPrInfo>>;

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
