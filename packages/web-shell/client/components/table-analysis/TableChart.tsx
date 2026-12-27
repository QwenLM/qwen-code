/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { Fragment, useMemo, useState, type ReactNode } from 'react';
import { useI18n } from '../../i18n';
import { dataResultMessages } from '../messages/data-result-messages';
import type { TableSelection } from '../table-selection/selection';
import { Button } from '../ui/button';
import {
  chartSample,
  sameSample,
  MAX_SAMPLE_ROWS,
  MAX_SAMPLE_COLUMNS,
  type ChartSample,
} from './chart-data';
import { chartCell, ChartPoint } from './ChartPoint';
import {
  AnalysisQuickActions,
  type AnalysisDraft,
} from './AnalysisQuickActions';
import { chartMessages } from './messages';

export function SampleScope({
  selection,
  sample,
}: {
  selection: TableSelection;
  sample: ChartSample;
}) {
  const { language } = useI18n();
  const m = chartMessages[language];
  const { scope } = sample;
  const result = scope.input === 'result';
  const { omittedRows, omittedColumns } = scope;
  const clipped = omittedRows > 0 || omittedColumns > 0;
  return (
    <>
      {result ? (
        <>
          {dataResultMessages[language].shown}:{' '}
          <bdi dir="ltr">
            {scope.returnedRows ?? scope.inputRows}
            {scope.totalRows !== undefined && ` / ${scope.totalRows}`}
          </bdi>
          {scope.totalRows === undefined && (
            <> · {dataResultMessages[language].unknown}</>
          )}
          {' · '}
          {m.columns}: {scope.inputColumns}
        </>
      ) : (
        <>
          {selection.source} {selection.path && <bdi>{selection.path}</bdi>} ·{' '}
          {m.total}: {scope.totalRows ?? m.unknown}
          {scope.returnedRows !== undefined && (
            <>
              {' '}
              · {m.preview}: {scope.returnedRows}
            </>
          )}
          {scope.input === 'selection' && scope.filteredRows !== undefined && (
            <>
              {' '}
              · {m.filtered}: {scope.filteredRows}
            </>
          )}
          {' · '}
          {scope.input === 'filtered' ? m.filtered : m.selection}{' '}
          <bdi dir="ltr">
            {scope.inputRows} × {scope.inputColumns}
          </bdi>
        </>
      )}
      {selection.sort && (
        <>
          {' '}
          · <bdi>{selection.sort}</bdi>
        </>
      )}
      {scope.previewTruncated && (
        <> · {result ? m.resultTruncated : m.truncated}</>
      )}
      <div>
        {m.sample}: {clipped && `${m.first} `}
        <bdi dir="ltr">
          {scope.sampleRows} × {scope.sampleColumns}
        </bdi>
        {' · '}
        {m.limit}: {m.first} {MAX_SAMPLE_ROWS} {m.rows}, {MAX_SAMPLE_COLUMNS}{' '}
        {m.columns}
        {clipped && (
          <>
            {' '}
            · {m.omitted}: {omittedRows} {m.rows}, {omittedColumns} {m.columns}
          </>
        )}
      </div>
    </>
  );
}

export function TableChart({
  selection,
  onAdd,
  onLocate,
  onDraft,
  highlighted,
  children,
}: {
  onDraft?: (draft: AnalysisDraft) => boolean;
  selection: TableSelection;
  onLocate?: TableSelection['locate'];
  highlighted?: (index: number) => boolean;
  onAdd?: (point: TableSelection) => boolean | 'unavailable';
  children?: (chart: ReactNode, sample: ChartSample) => ReactNode;
}) {
  const { language } = useI18n();
  const m = chartMessages[language];
  const sample = useMemo(() => chartSample(selection), [selection]);
  const { rows, columns, measures, best } = sample;
  const [point, setPoint] = useState<{ index: number; sample: ChartSample }>();
  const [line, setLine] = useState(false);
  const [measureId, setMeasureId] = useState<number>();
  const [dimensionId, setDimensionId] = useState<number>();
  const [cursor, setCursor] = useState(0);
  const select = (index: number) => {
    setCursor(index);
    setPoint({ index, sample });
  };
  if (point && !sameSample(point.sample, sample)) setPoint(undefined);
  const measure = measures.find((c) => c.index === measureId) ?? best;
  const dimensions = columns.filter((c) => c !== measure);
  const dimension =
    dimensions.find((c) => c.index === dimensionId) ?? dimensions[0];
  const rowLabel =
    sample.scope.input === 'result' || selection.source === 'Markdown'
      ? m.row
      : m.record;
  const invalid = rows.length - (measure?.count ?? 0);
  const numbers = measure?.numbers ?? [];
  const valid = numbers.filter((n) => n !== null);
  const first = numbers.findIndex((n) => n !== null);
  const tabStop = numbers[cursor] != null ? cursor : first;
  const min = Math.min(0, ...valid);
  const max = Math.max(0, ...valid);
  const x = (i: number) => `${((i + 0.5) / rows.length) * 100}%`;
  const span = max - min || 1;
  const y = (n: number) => `${5 + ((max - n) / span) * 90}%`;
  const zero = y(0);
  const selectClass =
    'h-9 w-full min-w-0 rounded-lg border border-input bg-background px-2 text-sm text-foreground';

  const chart = (
    <div
      data-web-shell-table-chart=""
      className="grid min-w-0 grid-cols-1 gap-3 tabular-nums"
    >
      <div
        className="text-xs text-muted-foreground [overflow-wrap:anywhere]"
        role="status"
      >
        <SampleScope selection={selection} sample={sample} />
        {measure && invalid > 0 && (
          <div>
            {m.invalid}: {invalid} / {rows.length}
          </div>
        )}
      </div>
      {onDraft && (
        <AnalysisQuickActions
          selection={selection}
          sample={sample}
          onDraft={onDraft}
        />
      )}
      {!measure ? (
        <p role="status">{m.empty}</p>
      ) : (
        <>
          <div className="flex flex-wrap items-end gap-2">
            <div className="flex flex-wrap gap-1">
              {[false, true].map((isLine) => (
                <Button
                  key={String(isLine)}
                  type="button"
                  size="sm"
                  className="h-9"
                  variant={line === isLine ? 'default' : 'outline'}
                  aria-pressed={line === isLine}
                  onClick={() => setLine(isLine)}
                >
                  {isLine ? m.line : m.bar}
                </Button>
              ))}
            </div>
            <div className="grid min-w-0 flex-1 basis-64 grid-cols-2 gap-2 text-xs text-muted-foreground">
              <label className="grid min-w-0 gap-1">
                {m.dimension}
                <select
                  className={selectClass}
                  value={dimension?.index ?? ''}
                  disabled={!dimension}
                  onChange={(e) => {
                    setPoint(undefined);
                    setDimensionId(Number(e.target.value));
                  }}
                >
                  {!dimension && <option value="">{rowLabel}</option>}
                  {dimensions.map((c) => (
                    <option key={c.index} value={c.index}>
                      {c.label}
                    </option>
                  ))}
                </select>
              </label>
              <label className="grid min-w-0 gap-1">
                {m.measure}
                <select
                  className={selectClass}
                  value={measure.index}
                  onChange={(e) => {
                    setPoint(undefined);
                    setMeasureId(Number(e.target.value));
                  }}
                >
                  {measures.map((c) => (
                    <option key={c.index} value={c.index}>
                      {c.label}
                    </option>
                  ))}
                </select>
              </label>
            </div>
          </div>
          <div
            className="overflow-x-auto rounded-lg bg-muted/50 p-2"
            dir="ltr"
            tabIndex={0}
            role="region"
            aria-label={`${measure.label} · ${dimension?.label ?? rowLabel}`}
          >
            <div style={{ minWidth: rows.length * 50 }}>
              <svg
                role="img"
                aria-label={`${line ? m.line : m.bar}: ${measure.label}`}
                width="100%"
                className="h-[clamp(88px,calc(100dvh-292px),164px)] text-[var(--agent-blue-500,var(--primary))] [[data-table-fullscreen-landscape=true]_&]:h-[clamp(88px,calc(100dvw-292px),164px)]"
              >
                <line
                  x2="100%"
                  y1={zero}
                  y2={zero}
                  stroke="var(--muted-foreground)"
                />
                {numbers.map((n, index) => {
                  if (n === null) return null;
                  const previous = numbers[index - 1];
                  return (
                    <Fragment key={index}>
                      {line && previous != null && (
                        <line
                          x1={x(index - 1)}
                          x2={x(index)}
                          y1={y(previous)}
                          y2={y(n)}
                          stroke="currentColor"
                          strokeWidth={2}
                          pointerEvents="none"
                        />
                      )}
                      <g
                        data-selection-index={index}
                        data-source-row={rows[index]}
                        className="cursor-pointer"
                        stroke={
                          highlighted?.(index) ? 'var(--foreground)' : undefined
                        }
                        fill={
                          point?.index === index
                            ? 'var(--foreground)'
                            : 'currentColor'
                        }
                        onClick={() => select(index)}
                      >
                        <ellipse
                          cx={x(index)}
                          cy={y(n)}
                          rx={21}
                          ry={21}
                          stroke="none"
                          fill="transparent"
                        />
                        {(line || n === 0) && (
                          <circle
                            cx={x(index)}
                            cy={y(n)}
                            r={point?.index === index ? 6 : 4}
                          />
                        )}
                        {!line && (
                          <rect
                            x={`${((index + 0.22) / rows.length) * 100}%`}
                            width={`${56 / rows.length}%`}
                            y={n < 0 ? zero : y(n)}
                            height={`${(Math.abs(n) / span) * 90}%`}
                            rx={2}
                          />
                        )}
                      </g>
                    </Fragment>
                  );
                })}
              </svg>
              <div
                role="list"
                className="flex text-center text-xs"
                aria-label={rowLabel}
                onKeyDown={(event) => {
                  if (event.altKey || event.ctrlKey || event.metaKey) return;
                  const buttons = Array.from(
                    event.currentTarget.querySelectorAll<HTMLButtonElement>(
                      'button:enabled',
                    ),
                  );
                  const i = buttons.findIndex((b) => b === event.target);
                  if (i < 0) return;
                  const next =
                    event.key === 'ArrowRight'
                      ? i + 1
                      : event.key === 'ArrowLeft'
                        ? i - 1
                        : event.key === 'Home'
                          ? 0
                          : event.key === 'End'
                            ? buttons.length - 1
                            : undefined;
                  if (next === undefined) return;
                  event.preventDefault();
                  buttons[next]?.focus();
                }}
              >
                {rows.map((row, i) => (
                  <div role="listitem" key={i} className="flex min-w-0 flex-1">
                    <button
                      type="button"
                      data-web-shell-chart-point={i}
                      data-table-highlighted={highlighted?.(i) || undefined}
                      aria-description={
                        highlighted?.(i) ? m.selection : undefined
                      }
                      disabled={numbers[i] === null}
                      aria-pressed={point?.index === i}
                      tabIndex={i === tabStop ? 0 : -1}
                      onFocus={() => setCursor(i)}
                      onClick={() => select(i)}
                      className="data-[table-highlighted]:ring-2 data-[table-highlighted]:ring-inset data-[table-highlighted]:ring-primary flex w-full min-w-0 flex-col items-center gap-0.5 rounded px-0.5 py-1 text-xs enabled:cursor-pointer enabled:aria-[pressed=false]:hover:bg-accent focus-visible:outline-2 focus-visible:outline-ring aria-pressed:bg-primary aria-pressed:text-primary-foreground"
                    >
                      <span
                        className="line-clamp-3 font-bold [overflow-wrap:anywhere]"
                        title={measure.cells[i]}
                      >
                        {numbers[i] === null ? (
                          <span aria-label={m.invalid}>—</span>
                        ) : (
                          measure.cells[i]
                        )}
                      </span>
                      {dimension && (
                        <bdi
                          className="line-clamp-2 [overflow-wrap:anywhere]"
                          title={dimension.cells[i]}
                        >
                          {chartCell(dimension, i) || '—'}
                        </bdi>
                      )}
                      <span>#{row}</span>
                    </button>
                  </div>
                ))}
              </div>
            </div>
          </div>
          {point ? (
            <ChartPoint
              key={point.index}
              selection={selection}
              sample={sample}
              index={point.index}
              dimension={dimension}
              measure={measure}
              onAdd={onAdd}
              onLocate={onLocate}
            />
          ) : (
            <span className="text-xs text-muted-foreground">
              # {rowLabel} · {m.select}
            </span>
          )}
        </>
      )}
    </div>
  );
  return children ? children(chart, sample) : chart;
}
