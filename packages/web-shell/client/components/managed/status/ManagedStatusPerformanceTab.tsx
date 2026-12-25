/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useState } from 'react';
import { useI18n } from '../../../i18n';
import { Button } from '../../ui/button';
import {
  formatStatusDurationMs,
  formatStatusPercent,
  formatStatusTime,
} from './managed-status-format';
import {
  useManagedStatusMessages,
  type ManagedStatusMessages,
} from './managed-status-messages';
import type {
  ManagedStatusLatencyPoint,
  ManagedStatusPerformanceWindow,
  ManagedStatusProvider,
} from './managed-status-types';
import { useManagedStatusPerformance } from './use-managed-status';
import styles from './ManagedStatus.module.css';

interface ManagedStatusPerformanceTabProps {
  statusProvider: ManagedStatusProvider;
  clientId: string;
  workspaceId?: string;
  active: boolean;
}

const WINDOWS: readonly ManagedStatusPerformanceWindow[] = ['1h', '6h', '24h'];

const SERIES_COLORS = {
  provision: '#f59e0b',
  claimWait: '#8b5cf6',
  ttft: '#3b82f6',
} as const;

function attributionLabel(code: string, msg: ManagedStatusMessages): string {
  switch (code) {
    case 'healthy':
      return msg.perfAttrHealthy;
    case 'runtime_provision':
      return msg.perfAttrProvision;
    case 'claim_wait':
      return msg.perfAttrClaimWait;
    case 'model_ttft':
      return msg.perfAttrModelTtft;
    case 'model_retries':
      return msg.perfAttrModelRetries;
    case 'upstream_rate_limited':
      return msg.perfAttrRateLimited;
    case 'runtime_cold_start':
      return msg.perfAttrProvision;
    case 'queue_wait':
      return msg.perfAttrClaimWait;
    case 'model_latency':
      return msg.perfAttrModelTtft;
    case 'insufficient_data':
      return msg.perfAttrInsufficient;
    default:
      return code;
  }
}

function LatencyDecompositionSvg({
  points,
  locale,
  msg,
}: {
  points: readonly ManagedStatusLatencyPoint[];
  locale: string;
  msg: ManagedStatusMessages;
}) {
  const hasAnySample = points.some(
    (p) =>
      p.runtimeProvisionMs !== null ||
      p.claimWaitMs !== null ||
      p.ttftMs !== null,
  );
  if (points.length === 0 || !hasAnySample) {
    return <div className={styles.stateText}>{msg.perfNoData}</div>;
  }

  const width = 560;
  const height = 140;
  const padLeft = 44;
  const padRight = 12;
  const padTop = 10;
  const padBottom = 22;
  const plotW = width - padLeft - padRight;
  const plotH = height - padTop - padBottom;

  const totals = points.map(
    (p) =>
      (p.runtimeProvisionMs === null ? 0 : Math.max(0, p.runtimeProvisionMs)) +
      (p.claimWaitMs === null ? 0 : Math.max(0, p.claimWaitMs)) +
      (p.ttftMs === null ? 0 : Math.max(0, p.ttftMs)),
  );
  const maxVal = Math.max(100, ...totals);
  const barStep = plotW / points.length;
  const barW = Math.max(4, Math.min(28, barStep * 0.65));

  const yPos = (val: number) => padTop + plotH - (val / maxVal) * plotH;

  return (
    <div className={styles.svgWrap}>
      <svg
        role="img"
        aria-label={msg.perfChartTitle}
        viewBox={`0 0 ${width} ${height}`}
        className={styles.svgChart}
      >
        {[0, 0.5, 1].map((frac) => {
          const y = padTop + plotH * (1 - frac);
          const tickVal = Math.round(maxVal * frac);
          return (
            <g key={frac}>
              <line
                x1={padLeft}
                y1={y}
                x2={width - padRight}
                y2={y}
                stroke="currentColor"
                strokeOpacity={0.14}
                strokeWidth={1}
              />
              <text
                x={padLeft - 6}
                y={y + 3}
                textAnchor="end"
                fontSize={10}
                fill="currentColor"
                opacity={0.65}
              >
                {formatStatusDurationMs(tickVal)}
              </text>
            </g>
          );
        })}

        {points.map((pt, idx) => {
          const x = padLeft + idx * barStep + (barStep - barW) / 2;
          const pRaw =
            pt.runtimeProvisionMs === null
              ? null
              : Math.max(0, pt.runtimeProvisionMs);
          const cRaw =
            pt.claimWaitMs === null ? null : Math.max(0, pt.claimWaitMs);
          const tRaw = pt.ttftMs === null ? null : Math.max(0, pt.ttftMs);
          const pMs = pRaw ?? 0;
          const cMs = cRaw ?? 0;
          const tMs = tRaw ?? 0;
          const y1 = yPos(pMs);
          const h1 = padTop + plotH - y1;
          const y2 = yPos(pMs + cMs);
          const h2 = y1 - y2;
          const y3 = yPos(pMs + cMs + tMs);
          const h3 = y2 - y3;
          return (
            <g key={`${pt.timestamp}-${idx}`}>
              <title>
                {`${formatStatusTime(pt.timestamp, locale)} · ${msg.perfSeriesProvision}: ${formatStatusDurationMs(pRaw)} · ${msg.perfSeriesClaimWait}: ${formatStatusDurationMs(cRaw)} · ${msg.perfSeriesTtft}: ${formatStatusDurationMs(tRaw)}`}
              </title>
              {pRaw !== null && h1 > 0 && (
                <rect
                  x={x}
                  y={y1}
                  width={barW}
                  height={h1}
                  fill={SERIES_COLORS.provision}
                />
              )}
              {cRaw !== null && h2 > 0 && (
                <rect
                  x={x}
                  y={y2}
                  width={barW}
                  height={h2}
                  fill={SERIES_COLORS.claimWait}
                />
              )}
              {tRaw !== null && h3 > 0 && (
                <rect
                  x={x}
                  y={y3}
                  width={barW}
                  height={h3}
                  fill={SERIES_COLORS.ttft}
                />
              )}
            </g>
          );
        })}

        <text
          x={padLeft}
          y={height - 4}
          textAnchor="start"
          fontSize={10}
          fill="currentColor"
          opacity={0.65}
        >
          {formatStatusTime(points[0]!.timestamp, locale)}
        </text>
        {points.length > 1 && (
          <text
            x={width - padRight}
            y={height - 4}
            textAnchor="end"
            fontSize={10}
            fill="currentColor"
            opacity={0.65}
          >
            {formatStatusTime(points.at(-1)!.timestamp, locale)}
          </text>
        )}
      </svg>

      <div className={styles.svgLegend}>
        <span className={styles.legendItem}>
          <span
            className={styles.legendSwatch}
            style={{ background: SERIES_COLORS.provision }}
          />
          {msg.perfSeriesProvision}
        </span>
        <span className={styles.legendItem}>
          <span
            className={styles.legendSwatch}
            style={{ background: SERIES_COLORS.claimWait }}
          />
          {msg.perfSeriesClaimWait}
        </span>
        <span className={styles.legendItem}>
          <span
            className={styles.legendSwatch}
            style={{ background: SERIES_COLORS.ttft }}
          />
          {msg.perfSeriesTtft}
        </span>
      </div>
    </div>
  );
}

export function ManagedStatusPerformanceTab({
  statusProvider,
  clientId,
  workspaceId,
  active,
}: ManagedStatusPerformanceTabProps) {
  const { language } = useI18n();
  const msg = useManagedStatusMessages();
  const [window, setWindow] = useState<ManagedStatusPerformanceWindow>('1h');
  const { data, loading, error, reload } = useManagedStatusPerformance({
    statusProvider,
    clientId,
    workspaceId,
    window,
    active,
  });

  const windowLabel: Record<ManagedStatusPerformanceWindow, string> = {
    '1h': msg.perfWindow1h,
    '6h': msg.perfWindow6h,
    '24h': msg.perfWindow24h,
  };

  return (
    <div className={styles.list}>
      <div className={styles.toolbar}>
        <div
          className={styles.filterBar}
          role="group"
          aria-label={msg.perfWindowGroup}
        >
          {WINDOWS.map((w) => (
            <button
              key={w}
              type="button"
              className={`${styles.filterChip} ${w === window ? styles.filterChipActive : ''}`}
              aria-pressed={w === window}
              onClick={() => setWindow(w)}
            >
              {windowLabel[w]}
            </button>
          ))}
        </div>
        <div className={styles.toolbarEnd}>
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={loading}
            onClick={() => void reload()}
          >
            {loading ? msg.refreshing : msg.refresh}
          </Button>
        </div>
      </div>

      {!data && loading && (
        <div className={styles.stateText}>{msg.loading}</div>
      )}

      {!data && error && (
        <div className={styles.stateText}>
          <div>
            {msg.failedToLoad}: {error.message}
          </div>
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="mt-2"
            onClick={() => void reload()}
          >
            {msg.retry}
          </Button>
        </div>
      )}

      {data && (
        <>
          <div className={styles.kpiGrid} data-managed-perf-kpis>
            <div className={styles.kpiCard}>
              <div className={styles.kpiValue}>
                {formatStatusDurationMs(data.kpis.queueAndProvisionAvgMs)}
              </div>
              <div className={styles.kpiLabel}>{msg.perfQueueProvisionAvg}</div>
            </div>
            <div className={styles.kpiCard}>
              <div className={styles.kpiValue}>
                {formatStatusDurationMs(data.kpis.ttftAvgMs)}
              </div>
              <div className={styles.kpiLabel}>{msg.perfTtftAvg}</div>
            </div>
            <div className={styles.kpiCard}>
              <div className={styles.kpiValue}>
                {data.kpis.effectiveOutputTokPerSec != null
                  ? `${data.kpis.effectiveOutputTokPerSec.toFixed(1)} tok/s`
                  : '—'}
              </div>
              <div className={styles.kpiLabel}>
                {msg.perfEffectiveOutputSpeed}
              </div>
            </div>
            <div className={styles.kpiCard}>
              <div className={styles.kpiValue}>
                {formatStatusPercent(data.kpis.retryRate)}
              </div>
              <div className={styles.kpiLabel}>{msg.perfRetryRate}</div>
            </div>
          </div>

          <section className={styles.card} aria-label={msg.perfChartTitle}>
            <div>
              <h4 className={styles.cardTitle}>{msg.perfChartTitle}</h4>
              <div className={styles.itemMeta}>{msg.perfChartSub}</div>
            </div>
            <LatencyDecompositionSvg
              points={data.latencySeries}
              locale={language}
              msg={msg}
            />
          </section>

          <div className={styles.grid}>
            <section
              className={styles.card}
              aria-label={msg.perfAttributionTitle}
            >
              <h4 className={styles.cardTitle}>{msg.perfAttributionTitle}</h4>
              <div className={styles.noticeBanner}>
                {attributionLabel(data.primaryAttributionCode, msg)}
              </div>
              <h5 className={styles.cardTitle}>{msg.perfFailuresTitle}</h5>
              <div className={styles.row}>
                <span className={styles.rowLabel}>{msg.perfFailure429}</span>
                <span className={styles.rowValue}>
                  {data.failureBreakdown.rateLimited429}
                </span>
              </div>
              <div className={styles.row}>
                <span className={styles.rowLabel}>{msg.perfFailure5xx}</span>
                <span className={styles.rowValue}>
                  {data.failureBreakdown.server5xx}
                </span>
              </div>
              <div className={styles.row}>
                <span className={styles.rowLabel}>
                  {msg.perfFailureTimeout}
                </span>
                <span className={styles.rowValue}>
                  {data.failureBreakdown.timeout}
                </span>
              </div>
              <div className={styles.row}>
                <span className={styles.rowLabel}>
                  {msg.perfFailureTransport}
                </span>
                <span className={styles.rowValue}>
                  {data.failureBreakdown.transport}
                </span>
              </div>
              {data.failureBreakdown.other !== undefined && (
                <div className={styles.row}>
                  <span className={styles.rowLabel}>
                    {msg.perfFailureOther}
                  </span>
                  <span className={styles.rowValue}>
                    {data.failureBreakdown.other}
                  </span>
                </div>
              )}
            </section>

            <section
              className={styles.card}
              aria-label={msg.perfAsyncWorkloadsTitle}
            >
              <h4 className={styles.cardTitle}>
                {msg.perfAsyncWorkloadsTitle}
              </h4>
              <div className={styles.row}>
                <span className={styles.rowLabel}>{msg.perfSideQueries}</span>
                <span className={styles.rowValue}>
                  {data.asyncWorkloadCounts.activeSideQueries}
                </span>
              </div>
              <div className={styles.row}>
                <span className={styles.rowLabel}>{msg.perfWorktrees}</span>
                <span className={styles.rowValue}>
                  {data.asyncWorkloadCounts.activeWorktrees}
                </span>
              </div>
              <div className={styles.row}>
                <span className={styles.rowLabel}>
                  {msg.perfOutputCaptures}
                </span>
                <span className={styles.rowValue}>
                  {data.asyncWorkloadCounts.activeOutputCaptures}
                </span>
              </div>
            </section>
          </div>
        </>
      )}
    </div>
  );
}
