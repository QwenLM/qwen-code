/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useMemo, useState } from 'react';
import { ChevronDownIcon } from 'lucide-react';
import { useI18n } from '../../i18n';
import { Button } from '../ui/button';
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from '../ui/collapsible';
import type { ChartSample } from './chart-data';
import { columnProfile } from './column-profile';
import { profileMessages } from './profile-messages';

export function ColumnProfile({ sample }: { sample: ChartSample }) {
  const { language, t } = useI18n();
  const m = profileMessages[language];
  const [open, setOpen] = useState(false);
  const [selected, setSelected] = useState<number>();
  const { rows, columns } = sample;
  const column = columns.find((c) => c.index === selected) ?? columns[0];
  const profile = useMemo(
    () => (open && column && rows.length ? columnProfile(column) : undefined),
    [column, open, rows.length],
  );
  if (!column || !rows.length) return null;
  const ratio = (count: number, total: number) => {
    if (!total) return m.notApplicable;
    const percent = (count / total).toLocaleString(language, {
      style: 'percent',
      maximumFractionDigits: 1,
    });
    return `${count} / ${total} · ${percent}`;
  };
  const metric = (name: string, value: string | number) => (
    <div className="flex flex-wrap items-baseline justify-between gap-x-2">
      <dt className="text-muted-foreground">{name}</dt>
      <dd className="m-0 font-medium" dir="ltr">
        {value}
      </dd>
    </div>
  );
  return (
    <Collapsible
      open={open}
      onOpenChange={setOpen}
      className="mb-2 border-b pb-2 text-xs tabular-nums [overflow-wrap:anywhere]"
    >
      <CollapsibleTrigger asChild>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className="h-auto min-h-9 w-full justify-between px-1 text-start whitespace-normal"
          data-web-shell-column-profile-toggle=""
        >
          {m.title}
          <ChevronDownIcon aria-hidden className={open ? 'rotate-180' : ''} />
        </Button>
      </CollapsibleTrigger>
      <CollapsibleContent>
        {profile && (
          <div
            data-web-shell-column-profile=""
            className="grid min-w-0 grid-cols-1 gap-2 px-1 py-1"
          >
            <label className="grid min-w-0 gap-1">
              <span className="flex flex-wrap justify-between gap-x-1 text-muted-foreground">
                {m.column}
                <span>
                  {m.sample}{' '}
                  <bdi dir="ltr">
                    {rows.length} × {columns.length}
                  </bdi>
                </span>
              </span>
              <select
                aria-label={m.column}
                className="h-9 w-full min-w-0 rounded-lg border border-input bg-background px-2 text-sm text-foreground"
                value={column.index}
                onChange={(event) => setSelected(Number(event.target.value))}
              >
                {columns.map((c) => (
                  <option key={c.index} value={c.index}>
                    {c.label}
                  </option>
                ))}
              </select>
            </label>
            <dl aria-live="polite" aria-atomic="true" className="grid gap-1.5">
              {metric(m.blank, ratio(profile.blank, rows.length))}
              {metric(m.distinct, profile.distinct)}
              {metric(m.repeats, profile.repeats)}
              {metric(m.numeric, ratio(profile.numeric, profile.nonblank))}
              {profile.stats && (
                <>
                  {metric(t('markdownTable.selection.min'), profile.stats.min)}
                  {metric(t('markdownTable.selection.max'), profile.stats.max)}
                  {metric(
                    t('markdownTable.selection.average'),
                    profile.stats.mean,
                  )}
                </>
              )}
            </dl>
          </div>
        )}
      </CollapsibleContent>
    </Collapsible>
  );
}
