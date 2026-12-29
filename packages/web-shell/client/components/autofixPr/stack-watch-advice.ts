/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

interface StackWatchFacts {
  readonly confirmedRootConflict: 'self' | 'upstream' | 'none';
  readonly memberConflict:
    | 'none'
    | 'unattributed'
    | 'independent'
    | 'confirmed-inherited';
  readonly upstreamUpdated: boolean;
}

export function deriveStackWatchAdvice(facts: StackWatchFacts) {
  const { confirmedRootConflict, memberConflict, upstreamUpdated } = facts;
  const inherited =
    confirmedRootConflict === 'upstream' &&
    memberConflict === 'confirmed-inherited';

  return {
    checkRootFirst: confirmedRootConflict !== 'none',
    memberConflictAdvice:
      confirmedRootConflict === 'self' || memberConflict === 'none'
        ? 'none'
        : inherited
          ? 'wait-for-root'
          : 'inspect',
    recheckInOriginalSession: upstreamUpdated,
  } as const;
}
