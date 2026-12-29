/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

interface StackWatchFacts {
  /** Exact A4 edge for the conflict evidence, not the aggregate verdict. */
  readonly conflictEdge?: {
    readonly state: 'blocked' | 'unknown' | 'satisfied';
    readonly reason: string;
  };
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
    facts.conflictEdge?.state === 'blocked' &&
    facts.conflictEdge.reason === 'open' &&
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
