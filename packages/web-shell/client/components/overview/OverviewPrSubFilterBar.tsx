/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback, useMemo, useState } from 'react';
import { GitPullRequestIcon } from 'lucide-react';
import { useI18n } from '../../i18n';
import { Button } from '../ui/button';
import {
  countOverviewPrSubFilters,
  hasAnyOpenPr,
  PR_SUB_FILTERS,
  type OverviewPrSubFilter,
  type SessionCard,
  type SessionOverviewFilter,
} from './overview-model';
import {
  matchesOverviewTriage,
  type OverviewTriageFilter,
} from './overview-triage';

export interface OverviewPrSubFilterState {
  readonly value: OverviewPrSubFilter;
  readonly setValue: (next: OverviewPrSubFilter) => void;
  readonly reset: () => void;
  readonly counts: Record<OverviewPrSubFilter, number>;
  readonly hasPrSessions: boolean;
}

export function useOverviewPrSubFilter(
  cards: readonly SessionCard[],
  statusFilter: SessionOverviewFilter,
  triageFilter: OverviewTriageFilter | null = null,
): OverviewPrSubFilterState {
  const [value, setValue] = useState<OverviewPrSubFilter>('all');
  const reset = useCallback(() => setValue('all'), []);
  const counts = useMemo(() => {
    const scopedCards =
      triageFilter === null
        ? cards
        : cards.filter((card) => matchesOverviewTriage(card, triageFilter));
    return countOverviewPrSubFilters(scopedCards, statusFilter);
  }, [cards, statusFilter, triageFilter]);
  const hasPrSessions = useMemo(() => cards.some(hasAnyOpenPr), [cards]);
  return { value, setValue, reset, counts, hasPrSessions };
}

export interface OverviewPrSubFilterBarProps {
  readonly visible?: boolean;
  readonly state?: OverviewPrSubFilterState;
  readonly value?: OverviewPrSubFilter;
  readonly onChange?: (next: OverviewPrSubFilter) => void;
  readonly counts?: Record<OverviewPrSubFilter, number>;
}

export function OverviewPrSubFilterBar({
  visible = true,
  state,
  value,
  onChange,
  counts,
}: OverviewPrSubFilterBarProps) {
  const { t } = useI18n();
  const resolvedValue = state?.value ?? value ?? 'all';
  const resolvedOnChange = state?.setValue ?? onChange;
  const resolvedCounts = state?.counts ?? counts;
  if (!visible || !resolvedOnChange || !resolvedCounts) return null;
  return (
    <div
      className="flex max-w-full flex-wrap items-center gap-1 rounded-md border border-border/60 bg-muted/30 px-2 py-1"
      role="group"
      aria-label={t('sessionsOverview.prSubFilter.label')}
      data-web-shell-overview-pr-subfilter-bar
    >
      <span className="inline-flex items-center gap-1 pe-1 text-xs font-medium text-muted-foreground">
        <GitPullRequestIcon className="size-3.5 shrink-0" aria-hidden="true" />
        {t('sessionsOverview.prSubFilter.label')}
      </span>
      {PR_SUB_FILTERS.map((subFilter) => {
        const count = resolvedCounts[subFilter];
        const active = resolvedValue === subFilter;
        const disabled = subFilter !== 'all' && count === 0 && !active;
        return (
          <Button
            key={subFilter}
            type="button"
            size="sm"
            variant={active ? 'secondary' : 'ghost'}
            disabled={disabled}
            aria-pressed={active}
            className={`h-auto min-h-11 px-2.5 py-1 text-xs whitespace-nowrap sm:min-h-7 ${
              disabled ? 'opacity-50' : ''
            }`}
            data-web-shell-overview-pr-subfilter={subFilter}
            onClick={() => resolvedOnChange(subFilter)}
          >
            {t(`sessionsOverview.prSubFilter.${subFilter}`)}
            <span className="text-xs text-muted-foreground tabular-nums">
              {count}
            </span>
          </Button>
        );
      })}
    </div>
  );
}
