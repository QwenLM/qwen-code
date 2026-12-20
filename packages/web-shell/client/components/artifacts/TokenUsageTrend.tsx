/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useEffect, useMemo, useRef, useState, type PointerEvent } from 'react';
import { useI18n } from '../../i18n';
import { formatDuration } from '../messages/StatsMessage';
import {
  binCount,
  FAILURE_SAMPLE_CAP,
  formatChange,
  formatTrendClock,
  quantile,
  ranges,
  sampleSpeed,
  TIMING_SAMPLE_CAP,
  usageTrend,
  type Metric,
  type TrendSeries,
} from './usageTrend';
import styles from './TokenUsageTrend.module.css';

function display(value?: number) {
  return value === undefined ? '—' : value.toFixed(value < 1 ? 3 : 1);
}

function formatMetricStat(metric: Metric, value?: number): string {
  if (value === undefined) return '—';
  return metric === 'ttft'
    ? formatDuration(value * 1000)
    : `${display(value)} tok/s`;
}

function formatSummaryQuantile(metric: Metric, value?: number): string {
  if (value === undefined) return '—';
  return metric === 'ttft' ? formatDuration(value * 1000) : display(value);
}

const x = (index: number) => (index + 0.5) * 10;
function line(
  values: Array<number | undefined>,
  max: number,
  color: string | undefined,
  scaleX: number,
) {
  const y = (value: number) => 65 - (60 * value) / max;
  const path = values
    .map((v, i) =>
      v === undefined
        ? ''
        : `${values[i - 1] === undefined ? 'M' : 'L'}${x(i)},${y(v)}`,
    )
    .join('');
  if (!path) return null;
  return (
    <g>
      <path
        className={styles.line}
        data-share-color={color}
        d={path}
        vectorEffect="non-scaling-stroke"
      />
      {values.map((v, i) => {
        if (v === undefined) return null;
        const cx = x(i);
        const cy = y(v);
        return (
          <circle
            key={i}
            className={styles.dot}
            data-share-color={color}
            cx={cx}
            cy={cy}
            r={color ? 3 : 5}
            transform={
              scaleX !== 1
                ? `translate(${cx} ${cy}) scale(${1 / scaleX} 1) translate(${-cx} ${-cy})`
                : undefined
            }
          />
        );
      })}
    </g>
  );
}

function sparkline(values: Array<number | undefined>, max: number) {
  const last = Math.max(1, values.length - 1);
  const sx = (index: number) => 2 + (index / last) * 60;
  const sy = (value: number) => 17 - (14 * value) / max;
  const path = values
    .map((v, i) =>
      v === undefined
        ? ''
        : `${values[i - 1] === undefined ? 'M' : 'L'}${sx(i)},${sy(v)}`,
    )
    .join('');
  if (!path) return null;
  return (
    <g>
      <path className={styles.line} d={path} />
      {values.map(
        (v, i) =>
          v !== undefined && (
            <circle
              key={i}
              className={styles.dot}
              cx={sx(i)}
              cy={sy(v)}
              r={1.5}
            />
          ),
      )}
    </g>
  );
}

export function TokenUsageTrend({ series }: { series: TrendSeries[] }) {
  const { t, language } = useI18n();
  const clock = (at: number, span: number) =>
    formatTrendClock(at, span, language);
  const [range, setRange] = useState<keyof typeof ranges>('All');
  const [hidden, setHidden] = useState<ReadonlySet<string>>(new Set());
  const [active, setActive] = useState<number | null>(null);
  const [generation, setGeneration] = useState(false);
  const chartRef = useRef<HTMLDivElement>(null);
  const [chartWidth, setChartWidth] = useState(0);
  useEffect(() => {
    const node = chartRef.current;
    if (!node || typeof ResizeObserver !== 'function') return;
    const update = () => setChartWidth(node.clientWidth);
    update();
    const observer = new ResizeObserver(update);
    observer.observe(node);
    return () => observer.disconnect();
  }, []);
  const scaleX = chartWidth > 0 ? chartWidth / 300 : 1;
  const trend = useMemo(
    () => usageTrend(series, hidden, range),
    [series, hidden, range],
  );
  const { models, legacy, start, end, span } = trend;
  const labels = {
    effective: t('tokenUsage.effective'),
    generation: t('tokenUsage.generationSpeed'),
    ttft: `TTFT · ${t('tokenUsage.firstToken')}`,
  };
  const speed = legacy || generation ? 'generation' : 'effective';
  const metrics: Metric[] = legacy
    ? ['generation', 'ttft']
    : ['effective', 'generation', 'ttft'];
  const clamp = (index: number) => Math.max(0, Math.min(binCount - 1, index));
  const point = (event: PointerEvent<SVGSVGElement>) => {
    const { left, width } = event.currentTarget.getBoundingClientRect();
    const offset = event.clientX - left;
    setActive(
      width <= 0 || offset < 0 || offset > width
        ? null
        : clamp(Math.floor((offset / width) * binCount)),
    );
  };
  const interval = (i: number) =>
    `${clock(start + (span * i) / binCount, span)} – ${clock(start + (span * (i + 1)) / binCount, span)}`;
  const activeModels =
    active === null
      ? []
      : models.filter(
          (m) =>
            m.bins[active]!.samples.length > 0 ||
            m.failures.some((f) => f.index === active),
        );
  return (
    <div className={styles.trend} data-testid="token-usage-trend">
      <div className={styles.header}>
        {!legacy && (
          <div
            className={styles.metricToggle}
            role="group"
            aria-label={t('tokenUsage.trendMode')}
          >
            {(['effective', 'generation'] as const).map((mode) => (
              <button
                key={mode}
                type="button"
                aria-pressed={speed === mode}
                onClick={() => setGeneration(mode === 'generation')}
              >
                {labels[mode]}
              </button>
            ))}
          </div>
        )}
        <div
          className={styles.metricToggle}
          role="group"
          aria-label={t('tokenUsage.trendRange')}
        >
          {(Object.keys(ranges) as Array<keyof typeof ranges>).map((r) => (
            <button
              key={r}
              type="button"
              aria-pressed={range === r}
              onClick={() => {
                setRange(r);
                setActive(null);
              }}
            >
              {r === 'All' ? t('tokenUsage.trendAll') : r}
            </button>
          ))}
        </div>
      </div>
      {series.length === 1 && (
        <div className={styles.singleModel} data-share-color={series[0]!.color}>
          <span className={styles.swatch} aria-hidden="true" />
          <span className={styles.legendName} title={series[0]!.key}>
            {series[0]!.label}
          </span>
        </div>
      )}
      {series.length > 1 && (
        <ul className={styles.legend}>
          {series.map((s) => (
            <li key={s.key} data-share-color={s.color}>
              <button
                type="button"
                aria-pressed={models.some((m) => m.key === s.key)}
                onClick={() => {
                  const next = new Set(
                    series
                      .filter((item) => !models.some((m) => m.key === item.key))
                      .map((item) => item.key),
                  );
                  if (next.has(s.key)) next.delete(s.key);
                  else next.add(s.key);
                  setHidden(next.size === series.length ? new Set() : next);
                  setActive(null);
                }}
              >
                <span className={styles.swatch} aria-hidden="true" />
                <span className={styles.legendName} title={s.key}>
                  {s.label}
                </span>
              </button>
            </li>
          ))}
        </ul>
      )}
      {legacy && <p className={styles.note}>{t('tokenUsage.legacyTrend')}</p>}
      {trend.limited && (
        <p className={styles.note}>
          {t('tokenUsage.timingLimit', { count: TIMING_SAMPLE_CAP })}
        </p>
      )}
      {trend.failuresLimited && (
        <p className={styles.note}>
          {t('tokenUsage.failureLimit', { count: FAILURE_SAMPLE_CAP })}
        </p>
      )}
      {metrics.map((metric) => {
        const { value, count, p50, p95, change, spark } = trend.summary(metric);
        return (
          <div key={metric} className={styles.stat}>
            <div className={styles.header}>
              <strong>{labels[metric]}</strong>
              <strong dir="ltr">{formatMetricStat(metric, value)}</strong>
              <svg
                aria-hidden="true"
                width="64"
                height="20"
                viewBox="0 0 64 20"
              >
                {sparkline(spark, Math.max(...spark.map((v) => v ?? 0)) || 1)}
              </svg>
            </div>
            <span dir="ltr">
              n={count} · P50 {formatSummaryQuantile(metric, p50)} · P95{' '}
              {formatSummaryQuantile(metric, p95)}
            </span>
            {range !== 'All' && (
              <div>
                {t('tokenUsage.previous')}{' '}
                <bdi dir="ltr">{formatChange(change)}</bdi>
              </div>
            )}
          </div>
        );
      })}
      <div className={styles.chart} ref={chartRef}>
        {([speed, 'ttft'] as const).map((metric) => {
          const lines = models.map((m) => m.bins.map((b) => b[metric].value));
          const max = Math.max(...lines.flat().map((v) => v ?? 0));
          const failures =
            metric === 'ttft' && models.some((m) => m.failures.length);
          const height = failures ? 88 : 70;
          return (
            <div key={metric}>
              <div className={styles.header}>
                <strong>{labels[metric]}</strong>
                <span dir="ltr">
                  {metric === 'ttft'
                    ? `0 – ${max > 0 ? formatDuration(max * 1000) : formatDuration(0)}`
                    : `0 – ${display(max)} tok/s`}
                </span>
              </div>
              <svg
                viewBox={`0 0 300 ${height}`}
                preserveAspectRatio="none"
                width="100%"
                height={height}
                role="img"
                aria-label={labels[metric]}
                onPointerMove={point}
                onPointerDown={point}
                onPointerLeave={(event) => {
                  if (event.pointerType !== 'touch') setActive(null);
                }}
              >
                {[5, 35, 65].map((y) => (
                  <line
                    key={y}
                    className={styles.grid}
                    vectorEffect="non-scaling-stroke"
                    x1={0}
                    x2={300}
                    y1={y}
                    y2={y}
                  />
                ))}
                {models.map((m, i) => (
                  <g key={m.key}>
                    {line(lines[i]!, max || 1, m.color, scaleX)}
                    {failures &&
                      m.failures.map((f, j) => {
                        const fx = x(f.index);
                        return (
                          <path
                            key={j}
                            className={styles.failure}
                            vectorEffect="non-scaling-stroke"
                            d={`M${fx - 3.5},74l7,7m0,-7l-7,7`}
                            transform={
                              scaleX !== 1
                                ? `translate(${fx} 77.5) scale(${1 / scaleX} 1) translate(${-fx} -77.5)`
                                : undefined
                            }
                          />
                        );
                      })}
                  </g>
                ))}
                {active !== null && (
                  <line
                    className={styles.crosshair}
                    vectorEffect="non-scaling-stroke"
                    x1={x(active)}
                    x2={x(active)}
                    y1={0}
                    y2={height}
                  />
                )}
              </svg>
            </div>
          );
        })}
        <div
          className={styles.header}
          dir="ltr"
          role="slider"
          tabIndex={0}
          aria-label={t('tokenUsage.trendTitle')}
          aria-valuemin={1}
          aria-valuemax={binCount}
          aria-valuenow={(active ?? binCount - 1) + 1}
          aria-valuetext={interval(active ?? binCount - 1)}
          onKeyDown={(event) => {
            const index = active ?? binCount - 1;
            switch (event.key) {
              case 'Home':
                setActive(0);
                break;
              case 'End':
                setActive(binCount - 1);
                break;
              case 'ArrowLeft':
              case 'ArrowDown':
                setActive(clamp(index - 1));
                break;
              case 'ArrowRight':
              case 'ArrowUp':
                setActive(clamp(index + 1));
                break;
              case 'Escape':
                setActive(null);
                break;
              default:
                return;
            }
            event.preventDefault();
          }}
        >
          <span>{clock(start, span)}</span>
          <span>{clock(end, span)}</span>
        </div>
      </div>
      <div className={styles.tooltipSlot} aria-live="polite">
        {active !== null ? (
          <div role="tooltip" className={styles.tooltip}>
            <div className={styles.tipHeader}>
              <bdi dir="ltr">{interval(active)}</bdi>
            </div>
            {activeModels.length === 0 ? (
              <div className={styles.tipEmpty}>
                {t('tokenUsage.trendNoSamplesInBin')}
              </div>
            ) : (
              activeModels.map((m) => {
                const b = m.bins[active]!;
                const failuresInBin = m.failures.filter(
                  (f) => f.index === active,
                );
                return (
                  <div
                    key={m.key}
                    className={styles.tipModel}
                    data-share-color={m.color}
                  >
                    <div className={styles.tipModelTitle}>
                      <span className={styles.swatch} aria-hidden="true" />
                      <strong>{m.label}</strong>
                      <span>· n={b.samples.length}</span>
                      {b[speed].value !== undefined && (
                        <span>
                          · {labels[speed]} {display(b[speed].value)} tok/s
                        </span>
                      )}
                      {b.ttft.value !== undefined && (
                        <span>
                          · {t('tokenUsage.firstToken')}{' '}
                          {formatDuration(b.ttft.value * 1000)}
                        </span>
                      )}
                    </div>
                    {b.samples.map((p, i) => (
                      <div key={i} className={styles.tipSample}>
                        {p.source ? `${p.source} · ` : ''}
                        {t('tokenUsage.trendOutput', {
                          count: p.outputTokens,
                          duration: formatDuration(
                            p.generationMs +
                              (speed === 'effective' ? p.ttftMs : 0),
                          ),
                        })}{' '}
                        ·{' '}
                        {t('tokenUsage.trendTtftOnly', {
                          ttft: formatDuration(p.ttftMs),
                        })}
                      </div>
                    ))}
                    {failuresInBin.map((f, i) => (
                      <div key={i} className={styles.tipFailure}>
                        {clock(f.at, span)}
                        {f.source ? ` ${f.source}` : ''} ·{' '}
                        {t('tokenUsage.trendFailure', { kind: f.kind })}
                      </div>
                    ))}
                  </div>
                );
              })
            )}
          </div>
        ) : (
          <p className={styles.tooltipPlaceholder}>
            {t('tokenUsage.trendTooltipHint')}
          </p>
        )}
      </div>
      <p className={styles.note}>
        {t('tokenUsage.trendNote', { count: binCount })}
      </p>
    </div>
  );
}

/** Per-model output-speed spread: every sample as a dot on a shared scale. */
export function SpeedSpread({
  samples,
  legacy,
  scaleMax,
}: {
  samples: TrendSeries['samples'];
  legacy: boolean;
  scaleMax: number;
}) {
  const { t } = useI18n();
  const speeds = samples
    .map((sample) => sampleSpeed(sample, legacy))
    .filter((v): v is number => v !== undefined);
  if (speeds.length < 2 || !(scaleMax > 0)) return null;
  const p10 = quantile(speeds, 0.1)!;
  const p50 = quantile(speeds, 0.5)!;
  const p90 = quantile(speeds, 0.9)!;
  const pct = (value: number) => `${Math.min(100, (value / scaleMax) * 100)}%`;
  const text = t('tokenUsage.speedSpread', {
    p50: p50.toFixed(0),
    p10: p10.toFixed(0),
    p90: p90.toFixed(0),
  });
  return (
    <div className={styles.spread} data-testid="token-usage-speed-spread">
      <div className={styles.spreadTrack} aria-hidden="true">
        <div
          className={styles.spreadRange}
          style={{ left: pct(p10), width: `calc(${pct(p90)} - ${pct(p10)})` }}
        />
        {speeds.map((speed, index) => (
          <span
            key={index}
            className={styles.spreadDot}
            style={{ left: pct(speed) }}
          />
        ))}
        <span className={styles.spreadMedian} style={{ left: pct(p50) }} />
      </div>
      <span className={styles.spreadText} title={text}>
        {text}
      </span>
    </div>
  );
}
