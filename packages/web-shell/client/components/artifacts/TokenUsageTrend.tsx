/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useMemo, useState, type PointerEvent } from 'react';
import { useI18n } from '../../i18n';
import { formatDuration } from '../messages/StatsMessage';
import {
  binCount,
  quantile,
  ranges,
  sampleSpeed,
  usageTrend,
  type Metric,
  type TrendSeries,
} from './usageTrend';
import styles from './TokenUsageTrend.module.css';

function clock(at: number, span: number) {
  return new Date(at).toLocaleString([], {
    ...(span >= 86400000 ? { month: 'numeric', day: 'numeric' } : {}),
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
    ...(span < 60000 ? { fractionalSecondDigits: 3 } : {}),
  });
}

function display(value?: number) {
  return value === undefined ? '—' : value.toFixed(value < 1 ? 3 : 1);
}

function formatChange(change: number | undefined): string {
  if (change === undefined) return '—';
  const fixed = Math.abs(change) < 0.05 ? '0.0' : change.toFixed(1);
  return `${fixed !== '0.0' && change > 0 ? '+' : ''}${fixed}%`;
}

const x = (index: number) => (index + 0.5) * 10;
function line(values: Array<number | undefined>, max: number, color?: string) {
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
      <path className={styles.line} data-share-color={color} d={path} />
      {values.map(
        (v, i) =>
          v !== undefined && (
            <circle
              key={i}
              className={styles.dot}
              data-share-color={color}
              cx={x(i)}
              cy={y(v)}
              r={color ? 3 : 5}
            />
          ),
      )}
    </g>
  );
}

export function TokenUsageTrend({ series }: { series: TrendSeries[] }) {
  const { t } = useI18n();
  const [range, setRange] = useState<keyof typeof ranges>('All');
  const [hidden, setHidden] = useState<ReadonlySet<string>>(new Set());
  const [active, setActive] = useState<number | null>(null);
  const [generation, setGeneration] = useState(false);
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
  return (
    <div className={styles.trend} data-testid="token-usage-trend">
      <div className={styles.header}>
        <h3 className={styles.title}>{t('tokenUsage.trendTitle')}</h3>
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
        <p className={styles.note}>{t('tokenUsage.timingLimit')}</p>
      )}
      {trend.failuresLimited && (
        <p className={styles.note}>{t('tokenUsage.failureLimit')}</p>
      )}
      {metrics.map((metric) => {
        const { value, count, p50, p95, change, spark } = trend.summary(metric);
        const unit = metric === 'ttft' ? 's' : 'tok/s';
        return (
          <div key={metric} className={styles.stat}>
            <div className={styles.header}>
              {metric === 'ttft' || legacy ? (
                <strong>{labels[metric]}</strong>
              ) : (
                <button
                  type="button"
                  aria-pressed={metric === speed}
                  onClick={() => setGeneration(metric === 'generation')}
                >
                  {labels[metric]}
                </button>
              )}
              <strong dir="ltr">
                {display(value)} {unit}
              </strong>
              <svg
                aria-hidden="true"
                width="64"
                height="20"
                viewBox="0 0 300 70"
                preserveAspectRatio="none"
              >
                {line(spark, Math.max(...spark.map((v) => v ?? 0)) || 1)}
              </svg>
            </div>
            <span dir="ltr">
              n={count} · P50 {display(p50)} · P95 {display(p95)}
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
      <div
        className={styles.chart}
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
        {([speed, 'ttft'] as const).map((metric) => {
          const lines = models.map((m) => m.bins.map((b) => b[metric].value));
          const max = Math.max(...lines.flat().map((v) => v ?? 0));
          const failures =
            metric === 'ttft' && models.some((m) => m.failures.length);
          return (
            <div key={metric}>
              <div className={styles.header}>
                <strong>{labels[metric]}</strong>
                <span dir="ltr">
                  0 – {display(max)}{' '}
                  {metric === 'ttft' ? t('tokenUsage.trendSeconds') : 'tok/s'}
                </span>
              </div>
              <svg
                viewBox={`0 0 300 ${failures ? 88 : 70}`}
                preserveAspectRatio="none"
                width="100%"
                height={failures ? 88 : 70}
                role="img"
                aria-label={labels[metric]}
                onPointerMove={point}
                onPointerDown={point}
              >
                {[5, 35, 65].map((y) => (
                  <line
                    key={y}
                    className={styles.grid}
                    x1={0}
                    x2={300}
                    y1={y}
                    y2={y}
                  />
                ))}
                {models.map((m, i) => (
                  <g key={m.key}>
                    {line(lines[i]!, max || 1, m.color)}
                    {failures &&
                      m.failures.map((f, j) => (
                        <path
                          key={j}
                          className={styles.failure}
                          d={`M${x(f.index) - 3.5},74l7,7m0,-7l-7,7`}
                        />
                      ))}
                  </g>
                ))}
                {active !== null && (
                  <line
                    className={styles.crosshair}
                    x1={x(active)}
                    x2={x(active)}
                    y1={0}
                    y2={failures ? 88 : 70}
                  />
                )}
              </svg>
            </div>
          );
        })}
        <div className={styles.header} dir="ltr">
          <span>{clock(start, span)}</span>
          <span>{clock(end, span)}</span>
        </div>
      </div>
      <div aria-live="polite">
        {active !== null && (
          <div role="tooltip" className={styles.tooltip}>
            <bdi dir="ltr">{interval(active)}</bdi>
            {models.map((m) => {
              const b = m.bins[active]!;
              return (
                <div key={m.key} data-share-color={m.color}>
                  <strong>{m.label}</strong> · n={b.samples.length}
                  {metrics.map((metric) => (
                    <div key={metric}>
                      {labels[metric]} {display(b[metric].value)}{' '}
                      {metric === 'ttft' ? 's' : 'tok/s'}
                    </div>
                  ))}
                  {b.samples.map((p, i) => (
                    <div key={i}>
                      {p.source}{' '}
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
                  {m.failures
                    .filter((f) => f.index === active)
                    .map((f, i) => (
                      <div key={i}>
                        {clock(f.at, span)} {f.source}{' '}
                        {t('tokenUsage.trendFailure', { kind: f.kind })}
                      </div>
                    ))}
                </div>
              );
            })}
          </div>
        )}
      </div>
      <p className={styles.note}>{t('tokenUsage.trendNote')}</p>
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
