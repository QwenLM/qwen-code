/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useState } from 'react';
import { useI18n } from '../../i18n';
import { selectionMessages } from '../table-selection/messages';
import {
  isDataResultSelection,
  type TableSelection,
} from '../table-selection/selection';
import { Button } from '../ui/button';
import type { ChartSample } from './chart-data';
import { chartMessages } from './messages';

type Column = ChartSample['columns'][number];

export function chartCell(column: Column, index: number) {
  return column.values[index] === null ? <i>NULL</i> : column.cells[index];
}

export function ChartPoint({
  selection,
  sample,
  index,
  dimension,
  measure,
  onAdd,
  onLocate,
}: {
  onLocate?: TableSelection['locate'];
  selection: TableSelection;
  sample: ChartSample;
  index: number;
  dimension?: Column;
  measure: Column;
  onAdd?: (point: TableSelection) => boolean | 'unavailable';
}) {
  const { language, t } = useI18n();
  const blank = (
    <em className="text-muted-foreground">{t('markdownTable.emptyValue')}</em>
  );
  const m = chartMessages[language];
  const [blocked, setBlocked] = useState<
    'blocked' | 'unavailable' | undefined
  >();
  const row = sample.rows[index]!;
  const address = (c: Column) => `${c.letter}${row}`;
  const add = () => {
    if (!onAdd || !dimension) return;
    const column = (id: number) =>
      id === dimension.index ? dimension : measure;
    const added = onAdd({
      ...selection,
      rowCount: 1,
      columns: [dimension.index, measure.index],
      address: `${address(dimension)}, ${address(measure)}`,
      sourceRow: () => row,
      heading: (id) => column(id).name,
      value: (_, id) => column(id).values[index]!,
    });
    setBlocked(
      added === true
        ? undefined
        : added === 'unavailable'
          ? 'unavailable'
          : 'blocked',
    );
  };
  return (
    <div
      data-web-shell-chart-point-details=""
      className="grid min-w-0 gap-2 border-t pt-2 text-xs [overflow-wrap:anywhere]"
    >
      <div role="status">
        <div className="text-muted-foreground">
          {selection.source === 'Markdown' ||
          isDataResultSelection(selection.source)
            ? m.row
            : m.record}{' '}
          <bdi>#{row}</bdi>
        </div>
        <div className="mt-1 grid grid-cols-2 gap-2">
          {[dimension, measure].map((c, i) => (
            <div key={i} className="min-w-0">
              <div className="text-muted-foreground">
                {i ? m.measure : m.dimension} ·{' '}
                <bdi>{c ? address(c) : `#${row}`}</bdi>
              </div>
              <bdi className="line-clamp-2 text-sm font-medium">
                {c ? chartCell(c, index) || blank : `#${row}`}
              </bdi>
            </div>
          ))}
        </div>
      </div>
      <div className="flex flex-wrap items-start gap-2">
        {onLocate && (
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="min-h-9 h-auto max-w-full whitespace-normal"
            data-web-shell-chart-locate=""
            onClick={() => onLocate(row, measure.index)}
          >
            {m.locate} · <bdi>{address(measure)}</bdi>
          </Button>
        )}
        {dimension && onAdd && (
          <Button
            type="button"
            size="sm"
            className="h-9 max-w-full whitespace-normal"
            data-web-shell-chart-point-add=""
            onClick={add}
          >
            {m.add}
          </Button>
        )}
        {!dimension && (
          <span className="text-muted-foreground">{m.single}</span>
        )}
        {blocked && (
          <span role="status">
            {blocked === 'unavailable'
              ? m.unavailable
              : selectionMessages[language].blocked}
          </span>
        )}
      </div>
      <details>
        <summary className="cursor-pointer py-1.5 font-medium">
          {m.details} ({sample.columns.length})
        </summary>
        <dl className="grid gap-1.5">
          {sample.columns.map((c) => (
            <div key={c.index} className="grid grid-cols-2 gap-2 border-t pt-1">
              <dt className="text-muted-foreground">
                <bdi>{address(c)}</bdi> <bdi>{c.name}</bdi>
              </dt>
              <dd className="m-0 whitespace-pre-wrap">
                <bdi>{chartCell(c, index) || blank}</bdi>
              </dd>
            </div>
          ))}
        </dl>
      </details>
    </div>
  );
}
