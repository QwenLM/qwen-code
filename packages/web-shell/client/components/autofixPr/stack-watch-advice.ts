/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

interface DependencyEdge {
  readonly upstreamSessionId: string;
  readonly state: 'blocked' | 'unknown' | 'satisfied';
  readonly reason: string;
}

interface StackWatchFacts {
  readonly dependencies?: {
    readonly state: DependencyEdge['state'];
    readonly edges: readonly DependencyEdge[];
  };
  /** Repeated session IDs are valid; use the exact edge from this snapshot. */
  readonly conflictEdge?: DependencyEdge;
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
    facts.dependencies?.state === 'blocked' &&
    facts.dependencies.edges.includes(facts.conflictEdge) &&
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
