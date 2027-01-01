/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

interface DecisionEpisode {
  readonly workspaceId: string;
  readonly caseId?: string;
  readonly decisionId?: string;
  readonly humanAction: string;
  readonly hasHumanDecision?: boolean;
}

function key(ep: DecisionEpisode): string {
  return JSON.stringify([ep.workspaceId, ep.caseId, ep.decisionId]);
}

export function linkedInboxOutcomeFilter(episodes: readonly DecisionEpisode[]) {
  const decisions = new Set<string>();
  for (const ep of episodes) {
    if (ep.humanAction !== 'none' && ep.caseId && ep.decisionId) {
      decisions.add(key(ep));
    }
  }
  return (ep: DecisionEpisode): boolean =>
    ep.humanAction === 'none' &&
    !!ep.caseId &&
    !!ep.decisionId &&
    (ep.hasHumanDecision === true || decisions.has(key(ep)));
}
