/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { type RefObject, useMemo, useRef, useState } from 'react';
import type { DaemonWorkspaceCapability } from '@qwen-code/sdk/daemon';
import type { DaemonScheduledTask } from '../../daemon/workspace/types';
import { useI18n } from '../../i18n';
import {
  disambiguateWorkspaceLabels,
  workspaceLabelForCwd,
} from '../../utils/workspace';
import { Button } from '../ui/button';
import { Input } from '../ui/input';
import { initialFilters, selectScheduledTasks } from './scheduled-task-list';

export function useScheduledTaskList(
  tasks: readonly DaemonScheduledTask[] | null,
  workspaces: readonly DaemonWorkspaceCapability[],
  primaryCwd?: string,
) {
  const [filters, setFilters] = useState(initialFilters);
  const searchRef = useRef<HTMLInputElement>(null);
  const labels = useMemo(() => {
    const paths = new Set(
      tasks?.map((task) => task.workspaceCwd ?? primaryCwd),
    );
    return new Map(
      disambiguateWorkspaceLabels(
        [...paths].flatMap((cwd) =>
          cwd ? [{ cwd, label: workspaceLabelForCwd(cwd, workspaces) }] : [],
        ),
      ).map(({ cwd, label }) => [cwd, label]),
    );
  }, [tasks, workspaces, primaryCwd]);
  const { visible, counts } = useMemo(
    () => selectScheduledTasks(tasks ?? [], filters, labels, primaryCwd),
    [tasks, filters, labels, primaryCwd],
  );
  return {
    visible,
    searchRef,
    controls: tasks?.length ? (
      <ScheduledTaskListControls
        searchRef={searchRef}
        filters={filters}
        onChange={setFilters}
        labels={labels}
        counts={counts}
      />
    ) : null,
  };
}

function ScheduledTaskListControls({
  searchRef,
  filters,
  onChange,
  labels,
  counts,
}: {
  searchRef: RefObject<HTMLInputElement | null>;
  filters: typeof initialFilters;
  onChange: (filters: typeof initialFilters) => void;
  labels: ReadonlyMap<string, string>;
  counts: ReturnType<typeof selectScheduledTasks>['counts'];
}) {
  const { t } = useI18n();
  const [expanded, setExpanded] = useState(false);
  const active = [
    filters.workspace,
    filters.mode,
    filters.schedule,
    filters.feature,
  ].filter(Boolean).length;
  const empty = counts[filters.status] === 0;
  function select(
    field: 'sort' | 'workspace' | 'mode' | 'schedule' | 'feature',
    label: string,
    options: string[][],
  ) {
    return (
      <select
        aria-label={label}
        value={filters[field]}
        onChange={(event) =>
          onChange({ ...filters, [field]: event.target.value })
        }
        className="min-h-9 min-w-0 max-w-full rounded-lg border border-input bg-background px-2 text-sm text-foreground focus-visible:outline-ring"
      >
        {field !== 'sort' && <option value="">{label}</option>}
        {options.map(([value, text]) => (
          <option key={value} value={value}>
            {text}
          </option>
        ))}
      </select>
    );
  }
  return (
    <div className="flex min-w-0 flex-col gap-2">
      <div className="flex flex-wrap items-center gap-2">
        <Input
          ref={searchRef}
          type="search"
          className="h-9 flex-[1_1_18rem]"
          aria-label={t('scheduledTasks.list.search')}
          placeholder={t('scheduledTasks.list.search')}
          value={filters.search}
          onChange={(event) =>
            onChange({ ...filters, search: event.target.value })
          }
        />
        <Button
          type="button"
          size="lg"
          variant="outline"
          aria-expanded={expanded}
          onClick={() => setExpanded(!expanded)}
        >
          {t('scheduledTasks.list.filters')}
          {active ? ` (${active})` : ''}
        </Button>
        {select('sort', t('sidebar.sortBy'), [
          ['created', t('scheduledTasks.list.created')],
          ['next', t('scheduledTasks.list.next')],
          ['recent', t('scheduledTasks.list.recent')],
          ['name', t('scheduledTasks.name')],
          ['attention', t('scheduledTasks.list.first')],
        ])}
      </div>
      {expanded && (
        <div className="flex flex-wrap gap-2 [&>select]:grow">
          {(labels.size > 1 || filters.workspace) &&
            select('workspace', t('scheduledTasks.workspace'), [
              ...labels,
              ...(filters.workspace && !labels.has(filters.workspace)
                ? [[filters.workspace, filters.workspace]]
                : []),
            ])}
          {select('schedule', t('scheduledTasks.schedule'), [
            ['once', t('scheduledTasks.runsOnce')],
            ['repeat', t('scheduledTasks.repeats')],
          ])}
          {select('mode', t('scheduledTasks.list.mode'), [
            ['persistent', t('scheduledTasks.sessionMode.persistent')],
            ['per_run', t('scheduledTasks.sessionMode.perRun')],
          ])}
          {select('feature', t('scheduledTasks.list.feature'), [
            ['gate', t('scheduledTasks.list.gate')],
            ['webhook', t('scheduledTasks.list.webhook')],
            ['channel', t('scheduledTasks.delivery.channel')],
            ['watch', t('scheduledTasks.list.watch')],
          ])}
        </div>
      )}
      <div
        role="group"
        aria-label={t('scheduledTasks.status')}
        className="flex flex-wrap items-center gap-1 tabular-nums"
      >
        {(['all', 'enabled', 'paused', 'attention'] as const).map((status) => (
          <Button
            key={status}
            type="button"
            variant={filters.status === status ? 'default' : 'ghost'}
            aria-pressed={filters.status === status}
            className="min-h-9 px-2 text-xs transition-none"
            onClick={() => onChange({ ...filters, status })}
          >
            {t(`scheduledTasks.list.${status}`)} {counts[status]}
          </Button>
        ))}
        {(active > 0 || filters.search || filters.status !== 'all') && (
          <Button
            type="button"
            variant="link"
            className="min-h-9 text-xs"
            onClick={() => {
              onChange({ ...initialFilters, sort: filters.sort });
              searchRef.current?.focus();
            }}
          >
            {t('scheduledTasks.list.clear')}
          </Button>
        )}
      </div>
      <div
        role="status"
        className={
          empty ? 'py-3 text-center text-sm text-muted-foreground' : 'sr-only'
        }
      >
        {empty
          ? t('scheduledTasks.list.empty')
          : t('scheduledTasks.count', { count: counts[filters.status] })}
      </div>
    </div>
  );
}
