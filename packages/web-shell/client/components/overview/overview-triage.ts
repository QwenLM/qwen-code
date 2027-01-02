/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { SessionCard } from './overview-model';

export type OverviewTriageReason =
  | 'question'
  | 'approval'
  | 'error'
  | 'prAttention';

export type OverviewTriageFilter = 'all' | OverviewTriageReason;

export const OVERVIEW_TRIAGE_REASON_ORDER: readonly OverviewTriageReason[] = [
  'question',
  'approval',
  'error',
  'prAttention',
];

export function getOverviewTriageReason(
  card: SessionCard,
): OverviewTriageReason | null {
  if (card.status === 'askUserQuestion') return 'question';
  if (card.status === 'needsApproval') return 'approval';
  if (card.status === 'error') return 'error';
  if (card.hasPrNeedsAction) return 'prAttention';
  return null;
}

export function deriveOverviewTriage(cards: readonly SessionCard[]): {
  total: number;
  counts: Record<OverviewTriageReason, number>;
  items: Array<{ card: SessionCard; reason: OverviewTriageReason }>;
} {
  const counts: Record<OverviewTriageReason, number> = {
    question: 0,
    approval: 0,
    error: 0,
    prAttention: 0,
  };
  const items: Array<{ card: SessionCard; reason: OverviewTriageReason }> = [];
  for (const card of cards) {
    const reason = getOverviewTriageReason(card);
    if (reason === null) continue;
    counts[reason] += 1;
    items.push({ card, reason });
  }
  return { total: items.length, counts, items };
}

export function matchesOverviewTriage(
  card: SessionCard,
  filter: OverviewTriageFilter,
): boolean {
  const reason = getOverviewTriageReason(card);
  if (reason === null) return false;
  return filter === 'all' || reason === filter;
}

export function sortCardsForTriage(
  cards: readonly SessionCard[],
  filter: OverviewTriageFilter | null,
): SessionCard[] {
  const copy = [...cards];
  if (filter === null) return copy;
  const rank = (card: SessionCard): number => {
    const reason = getOverviewTriageReason(card);
    return reason === null
      ? OVERVIEW_TRIAGE_REASON_ORDER.length
      : OVERVIEW_TRIAGE_REASON_ORDER.indexOf(reason);
  };
  return copy
    .map((card, index) => ({ card, index, rank: rank(card) }))
    .sort((a, b) => a.rank - b.rank || a.index - b.index)
    .map((entry) => entry.card);
}
