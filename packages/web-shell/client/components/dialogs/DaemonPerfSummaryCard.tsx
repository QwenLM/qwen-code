/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { DaemonStatusReport } from '@qwen-code/web-shell/daemon-react-sdk';
import { useI18n } from '../../i18n';
import { formatBytes, formatCount } from './daemon-status-format';
import { Card } from './daemon-status-ui';
import styles from './DaemonPerfSummaryCard.module.css';

function formatPerfMs(ms: number): string {
  if (!Number.isFinite(ms)) return '—';
  const clamped = Math.max(0, ms);
  if (clamped === 0) return '0 ms';
  if (clamped < 10) return `${clamped.toFixed(1)} ms`;
  return `${Math.round(clamped)} ms`;
}

export function DaemonPerfSummaryCard({
  perf,
}: {
  perf?: DaemonStatusReport['runtime']['perf'];
}) {
  const { t } = useI18n();
  if (!perf) return null;

  const { eventLoop, promptQueueWait, pipe } = perf;

  const renderPipeSummary = (bucket: {
    count: number;
    totalBytes: number;
    maxBytes: number;
  }) => {
    const countText = t('daemon.perf.messagesCount', { count: bucket.count });
    const totalText = formatBytes(bucket.totalBytes);
    const maxText = t('daemon.perf.maxPayload', {
      value: formatBytes(bucket.maxBytes),
    });
    return `${countText} · ${totalText} (${maxText})`;
  };

  return (
    <Card title={t('daemon.perf.title')} dataSection="perf">
      <div className={styles.perfGrid} data-daemon-perf-summary="">
        <div className={styles.perfGroup} data-perf-group="event-loop">
          <h4 className={styles.perfGroupTitle}>
            {t('daemon.perf.eventLoop')}
          </h4>
          <dl className={styles.statList}>
            <div className={styles.statItem}>
              <dt className={styles.statLabel}>p50</dt>
              <dd className={styles.statValue}>
                {formatPerfMs(eventLoop.p50Ms)}
              </dd>
            </div>
            <div className={styles.statItem}>
              <dt className={styles.statLabel}>p99</dt>
              <dd className={styles.statValue}>
                {formatPerfMs(eventLoop.p99Ms)}
              </dd>
            </div>
            <div className={styles.statItem}>
              <dt className={styles.statLabel}>{t('daemon.perf.max')}</dt>
              <dd className={styles.statValue}>
                {formatPerfMs(eventLoop.maxMs)}
              </dd>
            </div>
            <div className={styles.statItem}>
              <dt className={styles.statLabel}>{t('daemon.perf.mean')}</dt>
              <dd className={styles.statValue}>
                {formatPerfMs(eventLoop.meanMs)}
              </dd>
            </div>
          </dl>
        </div>

        {promptQueueWait && (
          <div className={styles.perfGroup} data-perf-group="prompt-queue-wait">
            <h4 className={styles.perfGroupTitle}>
              {t('daemon.perf.promptQueueWait')}
            </h4>
            <dl className={styles.statList}>
              <div className={styles.statItem}>
                <dt className={styles.statLabel}>{t('daemon.perf.count')}</dt>
                <dd className={styles.statValue}>
                  {formatCount(promptQueueWait.count)}
                </dd>
              </div>
              <div className={styles.statItem}>
                <dt className={styles.statLabel}>{t('daemon.perf.mean')}</dt>
                <dd className={styles.statValue}>
                  {formatPerfMs(promptQueueWait.meanMs)}
                </dd>
              </div>
              <div className={styles.statItem}>
                <dt className={styles.statLabel}>{t('daemon.perf.max')}</dt>
                <dd className={styles.statValue}>
                  {formatPerfMs(promptQueueWait.maxMs)}
                </dd>
              </div>
              <div className={styles.statItem}>
                <dt className={styles.statLabel}>{t('daemon.perf.last')}</dt>
                <dd
                  className={styles.statValue}
                  aria-label={
                    promptQueueWait.lastMs === null
                      ? t('daemon.perf.none')
                      : undefined
                  }
                  title={
                    promptQueueWait.lastMs === null
                      ? t('daemon.perf.none')
                      : undefined
                  }
                >
                  {promptQueueWait.lastMs === null
                    ? '—'
                    : formatPerfMs(promptQueueWait.lastMs)}
                </dd>
              </div>
            </dl>
          </div>
        )}

        <div className={styles.perfGroup} data-perf-group="acp-pipe">
          <h4 className={styles.perfGroupTitle}>{t('daemon.perf.pipe')}</h4>
          <div className={styles.pipeList}>
            <div className={styles.pipeRow}>
              <span className={styles.statLabel}>
                {t('daemon.perf.pipeInbound')}
              </span>
              <span className={styles.pipeValue}>
                {renderPipeSummary(pipe.inbound)}
              </span>
            </div>
            <div className={styles.pipeRow}>
              <span className={styles.statLabel}>
                {t('daemon.perf.pipeOutbound')}
              </span>
              <span className={styles.pipeValue}>
                {renderPipeSummary(pipe.outbound)}
              </span>
            </div>
          </div>
        </div>
      </div>
    </Card>
  );
}
