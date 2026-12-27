/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useState, type ReactNode } from 'react';
import { ChevronDown } from 'lucide-react';
import type { DaemonGoal } from '@qwen-code/web-shell/daemon-react-sdk';
import { useI18n } from '../../i18n';
import { getGoalActiveTimeMs } from '../GoalStatusStrip';
import { Button } from '../ui/button';
import { Input } from '../ui/input';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} from '../ui/dropdown-menu';
import styles from './GoalFilters.module.css';

function needsAttention({ snapshot }: DaemonGoal) {
  const status = snapshot.goal?.status;
  return status === 'blocked' || status === 'usage_limited';
}

function ratio(used?: number, budget?: number) {
  if (used === undefined || budget === undefined) return -1;
  return budget > 0 ? used / budget : 1;
}

function budgetUsage({ snapshot }: DaemonGoal, now: number) {
  const goal = snapshot.goal;
  return Math.max(
    ratio(goal?.turnCount, goal?.turnBudget),
    ratio(goal?.tokensUsed, goal?.tokenBudget),
    ratio(getGoalActiveTimeMs(snapshot, now), goal?.activeTimeBudgetMs),
  );
}

function filterMenu(
  label: string,
  options: Map<string, string>,
  value: string,
  onChange: (value: string) => void,
) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          type="button"
          variant="outline"
          className="max-w-full"
          aria-label={`${label}: ${options.get(value)}`}
        >
          <span className="truncate">{options.get(value)}</span>
          <ChevronDown aria-hidden />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent className="w-max max-w-[85vw] break-all">
        <DropdownMenuRadioGroup value={value} onValueChange={onChange}>
          {Array.from(options, ([id, text]) => (
            <DropdownMenuRadioItem key={id} value={id}>
              {text}
            </DropdownMenuRadioItem>
          ))}
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

export function useGoalFilters(
  goals: DaemonGoal[],
  workspaceDisplayLabel: (cwd: string) => string,
): { filters: ReactNode; visibleGoals: DaemonGoal[] } {
  const { t } = useI18n();
  const [query, setQuery] = useState('');
  const [cwd, setCwd] = useState('');
  const [sort, setSort] = useState('attention');
  const groups = {
    all: t('goals.filterAll'),
    active: t('goals.filterActive'),
    verifying: t('goal.activity.verifying'),
    paused: t('goal.status.paused'),
    attention: t('goals.attention'),
  };
  type Group = keyof typeof groups;
  const [group, setGroup] = useState<Group>('all');
  const workspaces = new Map([['', t('goals.allWorkspaces')]]);
  if (cwd) workspaces.set(cwd, workspaceDisplayLabel(cwd));
  const search = query.trim().toLowerCase();
  const matching = goals.filter((item) => {
    const goal = item.snapshot.goal;
    if (!goal) return false;
    const path = item.workspaceCwd;
    if (path && !workspaces.has(path))
      workspaces.set(path, workspaceDisplayLabel(path));
    if (cwd && path !== cwd) return false;
    return (
      !search ||
      [goal.objective, item.displayName, item.sessionId].some((text) =>
        text?.toLowerCase().includes(search),
      )
    );
  });
  const byGroup = {
    all: matching,
    active: matching.filter(
      ({ snapshot }) =>
        snapshot.goal?.status === 'active' && snapshot.activity !== 'verifying',
    ),
    verifying: matching.filter(
      ({ snapshot }) =>
        snapshot.goal?.status === 'active' && snapshot.activity === 'verifying',
    ),
    paused: matching.filter((item) => item.snapshot.goal?.status === 'paused'),
    attention: matching.filter(needsAttention),
  };
  const now = Date.now();
  const visibleGoals = byGroup[group].sort((a, b) => {
    if (sort === 'attention' && needsAttention(a) !== needsAttention(b))
      return needsAttention(a) ? -1 : 1;
    if (sort === 'budget')
      return budgetUsage(b, now) - budgetUsage(a, now) || b.setAt - a.setAt;
    return b.setAt - a.setAt;
  });
  const filters = (
    <div className={styles.filters}>
      <div className={styles.row}>
        <Input
          type="search"
          className={styles.search}
          aria-label={t('goals.search')}
          placeholder={t('goals.search')}
          value={query}
          onChange={(event) => setQuery(event.target.value)}
        />
        {(workspaces.size > 2 || cwd !== '') &&
          filterMenu(t('goals.workspace'), workspaces, cwd, setCwd)}
        {filterMenu(
          t('goals.sort'),
          new Map([
            ['attention', t('goals.attention')],
            ['newest', t('goals.newest')],
            ['budget', t('goals.budgetSort')],
          ]),
          sort,
          setSort,
        )}
        <Button
          type="button"
          variant="ghost"
          disabled={!query && !cwd && group === 'all' && sort === 'attention'}
          onClick={() => {
            setQuery('');
            setCwd('');
            setGroup('all');
            setSort('attention');
          }}
        >
          {t('goals.reset')}
        </Button>
      </div>
      <div className={styles.row}>
        {(Object.keys(groups) as Group[]).map((id) => (
          <Button
            key={id}
            type="button"
            aria-pressed={group === id}
            variant={group === id ? 'default' : 'outline'}
            onClick={() => setGroup(id)}
          >
            {groups[id]} {byGroup[id].length}
          </Button>
        ))}
      </div>
    </div>
  );
  return { filters, visibleGoals };
}
