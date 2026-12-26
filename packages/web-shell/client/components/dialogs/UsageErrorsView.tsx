/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { ReactNode } from 'react';
import type {
  DaemonUsageErrors,
  DaemonUsageQuotaWindow,
} from '@qwen-code/web-shell/daemon-react-sdk';
import { useI18n } from '../../i18n';
import { SvgLineChart } from './SvgLineChart';
import { UsageQuotaWindows } from './UsageQuotaWindows';
import {
  formatFailureReasonLabel,
  usageErrorsMessages,
} from './usage-errors-messages';
import tabStyles from './UsageDashboardTab.module.css';
import { dayMs, shortDayMs } from './usage-dashboard-dates';
import styles from './UsageErrorsView.module.css';

function formatErrorRate(rate: number): string {
  if (!Number.isFinite(rate) || rate <= 0) return '0%';
  const pct = rate * 100;
  if (pct < 0.1) return '<0.1%';
  return pct >= 10 ? `${Math.round(pct)}%` : `${pct.toFixed(1)}%`;
}

function formatShare(share: number): string {
  if (!Number.isFinite(share) || share <= 0) return '0%';
  return `${Math.round(share * 100)}%`;
}

export interface UsageErrorsViewProps {
  errors?: DaemonUsageErrors;
  quotaWindows?: readonly DaemonUsageQuotaWindow[];
  totalRequestsFallback?: number;
  rangeLabel?: ReactNode;
  onRefresh?: () => void;
  loading?: boolean;
}

export function UsageErrorsView({
  errors,
  quotaWindows,
  totalRequestsFallback = 0,
  rangeLabel,
  onRefresh,
  loading = false,
}: UsageErrorsViewProps) {
  const { t, language } = useI18n();
  const messages = usageErrorsMessages[language];

  const totalFailed = errors?.totalFailed ?? 0;
  const totalRequests = errors?.totalRequests ?? totalRequestsFallback;
  const errorRate = errors?.errorRate ?? 0;
  const topReason = errors?.byReason[0];
  const daily = errors?.daily ?? [];

  return (
    <>
      {(rangeLabel || onRefresh) && (
        <div className={styles.headerRow}>
          <span className={styles.rangeLabel}>{rangeLabel ?? ''}</span>
          {onRefresh && (
            <button
              type="button"
              className={tabStyles.refresh}
              onClick={onRefresh}
              disabled={loading}
            >
              {t('daemon.refresh')}
            </button>
          )}
        </div>
      )}
      <UsageQuotaWindows windows={quotaWindows} />
      {!errors ? (
        <div
          className={styles.emptyCard}
          data-testid="usage-errors-unavailable"
        >
          <div className={styles.emptyTitle}>{messages.unavailable}</div>
        </div>
      ) : totalFailed === 0 ? (
        <div className={styles.emptyCard} data-testid="usage-errors-empty">
          <div className={styles.emptyTitle}>{messages.emptyTitle}</div>
          <div className={styles.emptySub}>
            {totalRequests > 0
              ? messages.emptyWithRequests(totalRequests.toLocaleString())
              : messages.emptyNoRequests}
          </div>
        </div>
      ) : (
        <>
          <div className={styles.kpiRow} data-testid="usage-errors-kpis">
            <div className={styles.kpiCard}>
              <span className={styles.kpiLabel}>{messages.totalFailures}</span>
              <span className={`${styles.kpiValue} ${styles.kpiValueAlert}`}>
                {totalFailed.toLocaleString()}
              </span>
            </div>
            <div className={styles.kpiCard}>
              <span className={styles.kpiLabel}>{messages.errorRate}</span>
              <span
                className={`${styles.kpiValue} ${
                  errorRate >= 0.1
                    ? styles.kpiValueAlert
                    : errorRate >= 0.03
                      ? styles.kpiValueWarning
                      : ''
                }`}
              >
                {formatErrorRate(errorRate)}
              </span>
            </div>
            <div className={styles.kpiCard}>
              <span className={styles.kpiLabel}>{messages.topReason}</span>
              <span className={styles.kpiValue}>
                {topReason
                  ? formatFailureReasonLabel(topReason.reason, messages)
                  : '—'}
              </span>
            </div>
          </div>

          {daily.length > 1 && (
            <section
              className={tabStyles.section}
              aria-label={messages.dailyTrendTitle}
            >
              <h4 className={tabStyles.sectionTitle}>
                {messages.dailyTrendTitle}
              </h4>
              <div className={tabStyles.sectionSub}>
                {messages.dailyTrendSub}
              </div>
              <SvgLineChart
                series={[
                  {
                    label: messages.totalFailures,
                    values: daily.map((d) => d.failed),
                    color: 'var(--error-color)',
                  },
                ]}
                timestamps={daily.map((d) => dayMs(d.date))}
                format={(v) => Math.round(v).toLocaleString()}
                formatTime={(ms) => shortDayMs(ms, language)}
                ariaLabel={messages.dailyTrendTitle}
                peakLabel={t('daemon.charts.peak')}
              />
            </section>
          )}

          {errors && errors.byReason.length > 0 && (
            <section
              className={tabStyles.section}
              aria-label={messages.byReasonTitle}
            >
              <h4 className={tabStyles.sectionTitle}>
                {messages.byReasonTitle}
              </h4>
              <div className={tabStyles.sectionSub}>{messages.byReasonSub}</div>
              <div className={styles.reasonList}>
                {errors.byReason.map((item) => {
                  const widthPct = Math.max(
                    2,
                    Math.round(Math.max(0, Math.min(1, item.share)) * 100),
                  );
                  return (
                    <div key={item.reason} className={styles.reasonRow}>
                      <div className={styles.reasonHeader}>
                        <span className={styles.reasonName}>
                          {formatFailureReasonLabel(item.reason, messages)}
                        </span>
                        <span className={styles.reasonStats} dir="ltr">
                          {item.count.toLocaleString()} ·{' '}
                          {formatShare(item.share)}
                        </span>
                      </div>
                      <div className={styles.barTrack}>
                        <div
                          className={styles.barFill}
                          style={{ width: `${widthPct}%` }}
                        />
                      </div>
                    </div>
                  );
                })}
              </div>
            </section>
          )}

          {errors && errors.byModel.length > 0 && (
            <section
              className={tabStyles.section}
              aria-label={messages.byModelTitle}
            >
              <h4 className={tabStyles.sectionTitle}>
                {messages.byModelTitle}
              </h4>
              <div className={tabStyles.sectionSub}>{messages.byModelSub}</div>
              <div className={styles.tableWrap}>
                <table className={styles.table}>
                  <thead>
                    <tr>
                      <th>{messages.colModel}</th>
                      <th className={styles.numCell}>{messages.colFailures}</th>
                      <th className={styles.numCell}>{messages.colRequests}</th>
                      <th className={styles.numCell}>{messages.colRate}</th>
                      <th>{messages.colTopReason}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {errors.byModel.map((row) => (
                      <tr key={row.model}>
                        <td className={styles.modelCell} title={row.model}>
                          <bdi>{row.model}</bdi>
                        </td>
                        <td className={styles.numCell}>
                          {row.failed.toLocaleString()}
                        </td>
                        <td className={styles.numCell}>
                          {row.requests.toLocaleString()}
                        </td>
                        <td className={styles.numCell}>
                          {formatErrorRate(row.errorRate)}
                        </td>
                        <td>
                          <span className={styles.reasonBadge}>
                            {formatFailureReasonLabel(row.topReason, messages)}
                          </span>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </section>
          )}
        </>
      )}
    </>
  );
}
