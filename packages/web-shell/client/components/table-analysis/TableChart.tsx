/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  Fragment,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { chartImage, downloadChart, exportScope } from './chart-image';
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
import { histogram, numericPosition } from './chart-scale';
import { plotMessages } from './plot-messages';

type Mode = 'bar' | 'line' | 'horizontal' | 'scatter' | 'histogram';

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

declare const __QWEN_HTML_EXPORT__: true | undefined;

export const TableChart =
  typeof __QWEN_HTML_EXPORT__ === 'undefined' ? InteractiveChart : () => null;

function InteractiveChart({
  selection,
  onAdd,
  onLocate,
  onDraft,
  canExport,
  highlighted,
  children,
}: {
  onDraft?: (draft: AnalysisDraft) => boolean;
  selection: TableSelection;
  onLocate?: TableSelection['locate'];
  highlighted?: (index: number) => boolean;
  onAdd?: (point: TableSelection) => boolean | 'unavailable';
  canExport?: () => boolean;
  children?: (
    chart: ReactNode,
    sample: ChartSample,
    snapshot?: () => string,
  ) => ReactNode;
}) {
  const { language } = useI18n();
  const m = chartMessages[language];
  const sample = useMemo(() => chartSample(selection), [selection]);
  const { rows, columns, measures, best } = sample;
  const labels = { ...m, ...plotMessages[language] };
  const [point, setPoint] = useState<{
    index: number;
    series: number;
    sample: ChartSample;
  }>();
  const [mode, setMode] = useState<Mode>('bar');
  const [format, setFormat] = useState<'raw' | 'fixed' | 'percent'>('raw');
  const [secondId, setSecondId] = useState<number>();
  const [measureId, setMeasureId] = useState<number>();
  const [dimensionId, setDimensionId] = useState<number>();
  const [xId, setXId] = useState<number>();
  const [cursor, setCursor] = useState(0);
  const plot = useRef<SVGSVGElement>(null);
  const previousSample = useRef(sample);
  useEffect(() => {
    if (
      previousSample.current !== sample &&
      !sameSample(previousSample.current, sample)
    ) {
      setPoint(undefined);
      setMode('bar');
      setFormat('raw');
      setSecondId(undefined);
      setMeasureId(undefined);
      setDimensionId(undefined);
      setXId(undefined);
      setCursor(0);
    }
    previousSample.current = sample;
  }, [sample]);
  const select = (index: number, series: number) => {
    setCursor(index * Math.max(1, groups.length) + series);
    setPoint({ index, series, sample });
  };
  if (point && !sameSample(point.sample, sample)) {
    setPoint(undefined);
    return null;
  }
  const measure = measures.find((c) => c.index === measureId) ?? best;
  const line = mode === 'line';
  const horizontal = mode === 'horizontal';
  const scatter = mode === 'scatter';
  const aggregate = mode === 'histogram';
  const others = measures.filter((c) => c !== measure);
  const second = line ? others.find((c) => c.index === secondId) : undefined;
  const dimensions = (scatter ? others : columns).filter(
    (c) => c !== measure && c !== second,
  );
  const dimension = scatter
    ? (others.find((c) => c.index === xId) ?? others[0])
    : (dimensions.find((c) => c.index === dimensionId) ?? dimensions[0]);
  const formatter =
    format === 'raw'
      ? undefined
      : new Intl.NumberFormat(language, {
          style: format === 'percent' ? 'percent' : 'decimal',
          minimumFractionDigits: 2,
          maximumFractionDigits: 2,
        });
  const rowLabel =
    sample.scope.input === 'result' || selection.source === 'Markdown'
      ? m.row
      : m.record;
  const primary = (measure?.numbers ?? []).map((n, i) =>
    scatter && dimension?.numbers[i] == null ? null : n,
  );
  const invalid = primary.filter((n) => n === null).length;
  const valid = primary.filter((n) => n !== null);
  const bins = aggregate ? histogram(valid) : [];
  const groups = measure
    ? [measure, ...(second ? [second] : [])].map((column, s) => ({
        column,
        numbers: aggregate
          ? bins.map((b) => b.count)
          : s
            ? column.numbers
            : primary,
      }))
    : [];
  const all = groups.flatMap((g) => g.numbers);
  const first = all.findIndex((n) => n !== null);
  const tabStops = rows.flatMap((_, i) => groups.map((g) => g.numbers[i]));
  const tabStop =
    tabStops[cursor] != null ? cursor : tabStops.findIndex((n) => n != null);
  // Without a shared row, up/down cannot move between the two lines.
  const otherTabStop =
    second && !primary.some((n, i) => n != null && second.numbers[i] != null)
      ? tabStops.findIndex((n, i) => n != null && i % 2 !== tabStop % 2)
      : -1;
  const values = all.filter((n) => n !== null);
  const min = Math.min(0, ...values);
  const max = Math.max(0, ...values);
  const length = aggregate ? bins.length : rows.length;
  const positions = numericPosition(
    dimension?.numbers.filter(
      (n, i): n is number => n !== null && primary[i] != null,
    ) ?? [],
  );
  const x = (i: number) =>
    scatter
      ? positions(dimension!.numbers[i]!)
      : `${((i + 0.5) / length) * 100}%`;
  const span = max - min || 1;
  const y = (n: number) => `${5 + ((max - n) / span) * 90}%`;
  const across = (n: number) => `${5 + ((n - min) / span) * 90}%`;
  const zero = y(0);
  const selectNearest = (
    index: number,
    series: number,
    event: { clientX: number; clientY: number },
  ) => {
    if ((scatter || second) && plot.current) {
      // Transparent hit areas overlap. Compare rendered centers, including in rotated views.
      const selector = scatter
        ? '[data-selection-index]'
        : `[data-selection-index="${index}"]`;
      let nearest = Infinity;
      for (const mark of plot.current.querySelectorAll<SVGGElement>(selector)) {
        const rect = mark.getBoundingClientRect();
        if (!rect.width || !rect.height) continue;
        const distance = Math.hypot(
          event.clientX - rect.left - rect.width / 2,
          event.clientY - rect.top - rect.height / 2,
        );
        if (distance <= nearest) {
          nearest = distance;
          index = Number(mark.dataset.selectionIndex);
          series = Number(mark.dataset.series);
        }
      }
    }
    select(index, series);
  };
  const selectClass =
    'h-9 w-full min-w-0 rounded-lg border border-input bg-background px-2 text-sm text-foreground';

  const snapshot = () => {
    if (!plot.current || !measure || first < 0 || (canExport && !canExport()))
      return '';
    const captions = aggregate
      ? bins.map((b) => `${labels.frequency}: ${b.count} · ${b.label}`)
      : rows.map((row, i) => {
          const values = groups
            .map(({ column, numbers }) => {
              const n = numbers[i];
              return n == null
                ? column.values[i] === null
                  ? '∅ NULL'
                  : '—'
                : (formatter?.format(n) ?? column.cells[i]);
            })
            .join(' / ');
          if (scatter && primary[i] == null) return `#${row} · —`;
          const category =
            dimension?.values[i] === null ? '∅ NULL' : dimension?.cells[i];
          return `#${row} · ${values}${dimension ? ' · ' + (category || '—') : ''}`;
        });
    const title = [
      `${labels[mode]}: ${scatter ? 'Y · ' : ''}${measure.label}`,
      second && `┄ ${second.label}`,
      !aggregate &&
        dimension &&
        `${scatter ? 'X' : m.dimension}: ${dimension.label}`,
      !aggregate && `${labels.format}: ${labels[format]}`,
      invalid > 0 && `${m.invalid}: ${invalid} / ${rows.length}`,
      second &&
        second.count < rows.length &&
        `${second.letter} · ${m.invalid}: ${rows.length - second.count} / ${rows.length}`,
    ]
      .filter(Boolean)
      .join('\n');
    return chartImage(
      plot.current,
      exportScope(language, selection.source, sample.scope),
      captions,
      horizontal,
      scatter,
      title,
    );
  };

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
              {(
                ['bar', 'line', 'horizontal', 'scatter', 'histogram'] as const
              ).map((kind) => (
                <Button
                  key={kind}
                  type="button"
                  size="sm"
                  className="h-9"
                  disabled={kind === 'scatter' && !others.length}
                  variant={mode === kind ? 'default' : 'outline'}
                  aria-pressed={mode === kind}
                  onClick={() => {
                    if (kind !== mode) {
                      setPoint(undefined);
                      setMode(kind);
                    }
                  }}
                >
                  {labels[kind]}
                </Button>
              ))}
            </div>
            <div className="grid min-w-0 flex-1 basis-64 grid-cols-2 gap-2 text-xs text-muted-foreground">
              {!aggregate && (
                <label className="grid min-w-0 gap-1">
                  {scatter ? 'X' : m.dimension}
                  <select
                    className={selectClass}
                    value={dimension?.index ?? ''}
                    disabled={!dimension}
                    onChange={(e) => {
                      setPoint(undefined);
                      if (scatter) setXId(Number(e.target.value));
                      else setDimensionId(Number(e.target.value));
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
              )}
              <label className="grid min-w-0 gap-1">
                {scatter ? 'Y' : m.measure}
                <select
                  className={selectClass}
                  value={measure.index}
                  onChange={(e) => {
                    setPoint(undefined);
                    const next = Number(e.target.value);
                    if (scatter && next === dimension?.index) {
                      setXId(measure.index);
                    }
                    if (next === secondId) {
                      setSecondId(measure.index);
                    }
                    setMeasureId(next);
                  }}
                >
                  {measures.map((c) => (
                    <option key={c.index} value={c.index}>
                      {c.label}
                    </option>
                  ))}
                </select>
              </label>
              {line && others.length > 0 && (
                <label className="grid min-w-0 gap-1">
                  {labels.second} ┄
                  <select
                    className={selectClass}
                    value={second?.index ?? ''}
                    onChange={(e) => {
                      setPoint(undefined);
                      const next =
                        e.target.value === ''
                          ? undefined
                          : Number(e.target.value);
                      if (next !== undefined && next === dimension?.index) {
                        setDimensionId(second?.index);
                      }
                      setSecondId(next);
                    }}
                  >
                    <option value="">—</option>
                    {others.map((c) => (
                      <option key={c.index} value={c.index}>
                        {c.label}
                      </option>
                    ))}
                  </select>
                </label>
              )}
              {!aggregate && (
                <label className="grid min-w-0 gap-1">
                  {labels.format}
                  <select
                    className={selectClass}
                    value={format}
                    onChange={(e) => setFormat(e.target.value as typeof format)}
                  >
                    {(['raw', 'fixed', 'percent'] as const).map((f) => (
                      <option key={f} value={f}>
                        {labels[f]}
                      </option>
                    ))}
                  </select>
                </label>
              )}
            </div>
          </div>
          {first >= 0 && (!canExport || canExport()) && (
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="h-9 justify-self-start"
              title={labels.download}
              aria-label={labels.download}
              onClick={() => {
                const image = snapshot();
                if (image) downloadChart(image);
              }}
            >
              <span aria-hidden="true">↓</span> SVG
            </Button>
          )}
          {second && (
            <div className="text-xs [overflow-wrap:anywhere]">
              ━ {measure.label} · ┄ {second.label} ({m.invalid}:{' '}
              {rows.length - second.count} / {rows.length})
            </div>
          )}
          {first < 0 ? (
            <p role="status">{scatter ? labels.noPairs : m.empty}</p>
          ) : (
            <div
              className="overflow-x-auto rounded-lg bg-muted/50 p-2"
              dir="ltr"
              tabIndex={0}
              role="region"
              aria-label={`${measure.label} · ${aggregate ? labels.frequency : (dimension?.label ?? rowLabel)}`}
            >
              <div
                style={
                  horizontal
                    ? { display: 'grid', gridTemplateColumns: '2fr 1fr' }
                    : {
                        minWidth: scatter ? 0 : length * (aggregate ? 100 : 50),
                      }
                }
              >
                <svg
                  ref={plot}
                  role="img"
                  style={horizontal ? { height: length * 64 } : undefined}
                  aria-label={`${labels[mode]}: ${measure.label}${second ? ' · ' + second.label : ''}`}
                  width="100%"
                  className="h-[clamp(88px,calc(100dvh-292px),164px)] text-[var(--agent-blue-500,var(--primary))] [[data-table-fullscreen-landscape=true]_&]:h-[clamp(88px,calc(100dvw-292px),164px)]"
                >
                  {horizontal ? (
                    <line
                      x1={across(0)}
                      x2={across(0)}
                      y2="100%"
                      stroke="var(--muted-foreground)"
                    />
                  ) : (
                    <line
                      x2="100%"
                      y1={zero}
                      y2={zero}
                      stroke="var(--muted-foreground)"
                    />
                  )}
                  {groups.map(({ numbers, column }, s) => (
                    <g
                      key={column.index}
                      className={
                        s
                          ? 'text-[var(--agent-purple-600,var(--primary))]'
                          : undefined
                      }
                    >
                      {numbers.map((n, index) => {
                        const selected =
                          point?.index === index && point.series === s;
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
                                strokeDasharray={s ? '6 4' : undefined}
                                pointerEvents="none"
                              />
                            )}
                            <g
                              data-series={aggregate ? undefined : s}
                              data-selection-index={
                                aggregate ? undefined : index
                              }
                              data-source-row={
                                aggregate ? undefined : rows[index]
                              }
                              className={
                                aggregate ? undefined : 'cursor-pointer'
                              }
                              stroke={
                                !aggregate && highlighted?.(index)
                                  ? 'var(--foreground)'
                                  : undefined
                              }
                              fill={
                                selected ? 'var(--foreground)' : 'currentColor'
                              }
                              onClick={
                                aggregate
                                  ? undefined
                                  : (event) => selectNearest(index, s, event)
                              }
                            >
                              {!aggregate && (
                                <ellipse
                                  cx={horizontal ? across(n) : x(index)}
                                  cy={horizontal ? x(index) : y(n)}
                                  rx={scatter || second ? 9 : 21}
                                  ry={scatter || second ? 9 : 21}
                                  stroke="none"
                                  fill="transparent"
                                />
                              )}
                              {(line || scatter || (!aggregate && n === 0)) && (
                                <circle
                                  cx={horizontal ? across(n) : x(index)}
                                  cy={horizontal ? x(index) : y(n)}
                                  r={selected ? 6 : 4}
                                />
                              )}
                              {horizontal ? (
                                <rect
                                  x={across(Math.min(0, n))}
                                  y={`${((index + 0.22) / length) * 100}%`}
                                  width={`${(Math.abs(n) / span) * 90}%`}
                                  height={`${56 / length}%`}
                                  rx={2}
                                />
                              ) : (
                                !line &&
                                !scatter && (
                                  <rect
                                    x={`${((index + (aggregate ? 0 : 0.22)) / length) * 100}%`}
                                    width={`${(aggregate ? 99 : 56) / length}%`}
                                    y={n < 0 ? zero : y(n)}
                                    height={`${(Math.abs(n) / span) * 90}%`}
                                    rx={aggregate ? 0 : 2}
                                  />
                                )
                              )}
                            </g>
                          </Fragment>
                        );
                      })}
                    </g>
                  ))}
                </svg>
                {aggregate ? (
                  <div className="flex text-center text-xs">
                    {bins.map((b) => (
                      <div
                        key={b.label}
                        className="min-w-0 flex-1 [overflow-wrap:anywhere]"
                      >
                        {b.label}
                        <br />
                        {labels.frequency}: {b.count}
                      </div>
                    ))}
                  </div>
                ) : (
                  <div
                    role="list"
                    className={`flex text-center text-xs ${horizontal ? 'flex-col' : scatter ? 'flex-wrap' : ''}`}
                    aria-label={rowLabel}
                    onKeyDown={(event) => {
                      if (event.altKey || event.ctrlKey || event.metaKey)
                        return;
                      const buttons = Array.from(
                        event.currentTarget.querySelectorAll('button'),
                      );
                      const i = buttons.findIndex((b) => b === event.target);
                      if (i < 0) return;
                      const forward = horizontal ? 'ArrowDown' : 'ArrowRight';
                      const back = horizontal ? 'ArrowUp' : 'ArrowLeft';
                      const { key } = event;
                      let next: HTMLButtonElement | undefined;
                      if (key === 'Home') {
                        next = buttons.find((b) => !b.disabled);
                      } else if (key === 'End') {
                        next = buttons.reverse().find((b) => !b.disabled);
                      } else if (key === forward || key === back) {
                        const step =
                          key === forward ? groups.length : -groups.length;
                        let j = i + step;
                        while (buttons[j]?.disabled) j += step;
                        next = buttons[j];
                      } else if (second) {
                        if (key === 'ArrowDown' && i % 2 === 0)
                          next = buttons[i + 1];
                        if (key === 'ArrowUp' && i % 2 === 1)
                          next = buttons[i - 1];
                      }
                      if (!next || next.disabled) return;
                      event.preventDefault();
                      next.focus();
                    }}
                  >
                    {rows.map((row, i) => (
                      <div
                        role="listitem"
                        key={i}
                        className={`flex min-w-0 flex-col ${horizontal ? 'h-16 overflow-hidden' : scatter ? 'flex-1 basis-20' : 'flex-1'}`}
                      >
                        {groups.map(({ column, numbers }, s) => (
                          <button
                            key={column.index}
                            type="button"
                            data-web-shell-chart-point={i}
                            data-table-highlighted={
                              highlighted?.(i) || undefined
                            }
                            aria-description={
                              highlighted?.(i) ? m.selection : undefined
                            }
                            disabled={numbers[i] === null}
                            aria-pressed={
                              point?.index === i && point.series === s
                            }
                            tabIndex={
                              i * groups.length + s === tabStop ||
                              i * groups.length + s === otherTabStop
                                ? 0
                                : -1
                            }
                            onFocus={() => setCursor(i * groups.length + s)}
                            onClick={() => select(i, s)}
                            className="data-[table-highlighted]:ring-2 data-[table-highlighted]:ring-inset data-[table-highlighted]:ring-primary flex w-full min-w-0 flex-col items-center gap-0.5 rounded px-0.5 py-1 text-xs enabled:cursor-pointer enabled:aria-[pressed=false]:hover:bg-accent focus-visible:outline-2 focus-visible:outline-ring aria-pressed:bg-primary aria-pressed:text-primary-foreground"
                          >
                            <span
                              className={`${horizontal ? 'line-clamp-1' : 'line-clamp-3'} font-bold [overflow-wrap:anywhere]`}
                              title={column.cells[i]}
                            >
                              {second && `${column.letter}: `}
                              {numbers[i] == null ? (
                                <span aria-label={m.invalid}>—</span>
                              ) : (
                                (formatter?.format(numbers[i]) ??
                                column.cells[i])
                              )}
                            </span>
                            {dimension && (
                              <bdi
                                className={`${horizontal ? 'line-clamp-1' : 'line-clamp-2'} [overflow-wrap:anywhere]`}
                                title={dimension.cells[i]}
                              >
                                {chartCell(dimension, i) || '—'}
                              </bdi>
                            )}
                            <span>#{row}</span>
                          </button>
                        ))}
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </div>
          )}
          {aggregate || first < 0 ? null : point ? (
            <ChartPoint
              key={`${point.index}:${point.series}`}
              selection={selection}
              sample={sample}
              index={point.index}
              dimension={dimension}
              measure={groups[point.series]!.column}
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
  return children
    ? children(chart, sample, first >= 0 ? snapshot : undefined)
    : chart;
}
