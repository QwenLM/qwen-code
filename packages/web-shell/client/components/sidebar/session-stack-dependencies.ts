/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { DaemonSessionPrInfo } from '@qwen-code/sdk/daemon';

export interface StackDependencyEdge {
  upstreamSessionId: string;
  /** Only candidates scoped to this edge; keep unresolved edges with []. */
  candidates: readonly DaemonSessionPrInfo[];
}

type Verdict =
  | { state: 'satisfied'; reason: 'merged' }
  | { state: 'blocked'; reason: 'open' | 'closed' }
  | {
      state: 'unknown';
      reason: 'missing-pr' | 'ambiguous-pr' | 'missing-state';
    };

function evaluateEdge({ candidates }: StackDependencyEdge): Verdict {
  const delivered = candidates.filter(
    (pr) =>
      pr.source !== 'review' && pr.role !== 'review' && pr.role !== 'verify',
  );
  const [pr] = delivered;
  if (!pr) return { state: 'unknown', reason: 'missing-pr' };
  if (delivered.length > 1) return { state: 'unknown', reason: 'ambiguous-pr' };
  if (!pr.state) return { state: 'unknown', reason: 'missing-state' };
  if (pr.state === 'merged') return { state: 'satisfied', reason: 'merged' };
  return { state: 'blocked', reason: pr.state };
}

export interface StackDependencySummary {
  state: Verdict['state'];
  edges: readonly (StackDependencyEdge & Verdict)[];
}

export function evaluateStackDependencies(
  edges: readonly StackDependencyEdge[],
): StackDependencySummary | undefined {
  if (!edges.length) return undefined;
  const results = edges.map((edge) => ({ ...edge, ...evaluateEdge(edge) }));
  const state = results.some((edge) => edge.state === 'blocked')
    ? 'blocked'
    : results.some((edge) => edge.state === 'unknown')
      ? 'unknown'
      : 'satisfied';
  return { state, edges: results };
}
