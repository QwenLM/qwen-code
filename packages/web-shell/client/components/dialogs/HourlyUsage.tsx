/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { Fragment, useState } from 'react';
import type { DaemonUsageDashboard } from '@qwen-code/web-shell/daemon-react-sdk';
import { useI18n } from '../../i18n';
import { formatContextTokens } from '../../utils/formatTokenCount';
import { hourlyUsageMessages } from './hourly-usage-messages';
import { usageDashboardMessages } from './usage-dashboard-messages';
import tab from './UsageDashboardTab.module.css';
import styles from './HourlyUsage.module.css';

type Hourly = NonNullable<DaemonUsageDashboard['hourly']>;
type Hour = Hourly['hours'][number];

function clock(hour: number) {
  return `${String(hour).padStart(2, '0')}:00`;
}

export function HourlyUsage({ hourly }: { hourly: Hourly }) {
  const { t, language } = useI18n();
  const labels = hourlyUsageMessages[language];
  const metrics = {
    totalTokens: t('daemon.usage.dailyTokensTitle'),
    requests: t('daemon.usage.requests'),
  };
  const [metric, setMetric] = useState<keyof typeof metrics>('totalTokens');
  const [expanded, setExpanded] = useState(false);
  const [selection, setSelection] = useState<{ hour: number; row: boolean }>();
  const available = (h: Hour) => h.status === 'past' || h.status === 'current';
  const hours = hourly.hours.filter(available);
  const selected = hours.find((h) => h.hour === selection?.hour);
  const max = Math.max(0, ...hours.map((h) => h[metric]));
  const peak = max > 0 && hours.find((h) => h[metric] === max);

  function select(hour: number, row: boolean) {
    setSelection(
      selected?.hour === hour && selection?.row === row
        ? undefined
        : { hour, row },
    );
  }

  const detail = selected && (
    <div className={styles.detail} aria-live="polite">
      <strong>{clock(selected.hour)}</strong> · {metrics.totalTokens}{' '}
      {selected.totalTokens.toLocaleString()} · {metrics.requests}{' '}
      {selected.requests.toLocaleString()}
      <div>
        {t('daemon.usage.inputTokens')} {selected.inputTokens.toLocaleString()}{' '}
        · {t('daemon.usage.outputTokens')}{' '}
        {selected.outputTokens.toLocaleString()}
      </div>
      {selected.models.map(({ model, totalTokens }) => (
        <div key={model} className={styles.line}>
          <bdi>{model}</bdi>
          <span>{totalTokens.toLocaleString()}</span>
        </div>
      ))}
    </div>
  );

  return (
    <section className={tab.section} aria-label={labels.title}>
      <div className={styles.line}>
        <h4 className={tab.sectionTitle}>{labels.title}</h4>
        <div className={tab.segmented} role="group" aria-label={labels.title}>
          {(['totalTokens', 'requests'] as const).map((key) => (
            <button
              type="button"
              key={key}
              className={`${tab.segment} ${styles.metric}`}
              aria-pressed={metric === key}
              onClick={() => setMetric(key)}
            >
              {metrics[key]}
            </button>
          ))}
        </div>
      </div>
      {hourly.partial && <div className={tab.sectionSub}>{labels.partial}</div>}
      <div className={styles.chart} dir="ltr">
        {hourly.hours.map((h) => {
          const status = h.status === 'past' ? '' : labels[h.status];
          const title = [
            clock(h.hour),
            status,
            available(h) && `${metrics[metric]} ${h[metric].toLocaleString()}`,
          ]
            .filter(Boolean)
            .join(' · ');
          return (
            <button
              type="button"
              key={h.hour}
              className={styles.bar}
              data-status={h.status}
              disabled={!available(h)}
              aria-pressed={selected?.hour === h.hour}
              aria-label={title}
              title={title}
              onClick={() => select(h.hour, false)}
            >
              {available(h) && h[metric] > 0 && (
                <span style={{ height: `${(h[metric] / max) * 100}%` }} />
              )}
            </button>
          );
        })}
      </div>
      <div className={styles.axis} aria-hidden="true" dir="ltr">
        {[0, 6, 12, 18, 23].map((hour) => (
          <span key={hour} style={{ gridColumn: hour + 1 }}>
            {String(hour).padStart(2, '0')}
          </span>
        ))}
      </div>
      {!selection?.row && detail}
      <div className={styles.line}>
        <button
          type="button"
          className={tab.refresh}
          aria-expanded={expanded}
          onClick={() => {
            if (selection?.row) setSelection(undefined);
            setExpanded(!expanded);
          }}
        >
          {labels.rows} {expanded ? '−' : '+'}
        </button>
        {peak && (
          <span className={tab.sectionSub}>
            {t('daemon.charts.peak')} {clock(peak.hour)} ·{' '}
            {formatContextTokens(max)}
          </span>
        )}
      </div>
      {expanded && (
        <div>
          <div className={`${tab.dayRow} ${styles.row}`}>
            <span>{labels.hour}</span>
            <span>{metrics.totalTokens}</span>
            <span>{metrics.requests}</span>
            <span>{t('daemon.usage.sessions')}</span>
            <span>{usageDashboardMessages[language].cache}</span>
          </div>
          {hourly.hours.map((h) => (
            <Fragment key={h.hour}>
              <button
                type="button"
                className={`${tab.dayRow} ${styles.row}`}
                disabled={!available(h)}
                aria-pressed={selected?.hour === h.hour}
                onClick={() => select(h.hour, true)}
              >
                <time dir="ltr">{clock(h.hour)}</time>
                {h.status === 'future' || h.status === 'skipped' ? (
                  <span className={styles.unavailable}>{labels[h.status]}</span>
                ) : (
                  <>
                    <span>{formatContextTokens(h.totalTokens)}</span>
                    <span>{h.requests.toLocaleString()}</span>
                    <span>{h.sessions.toLocaleString()}</span>
                    <span>
                      {h.inputTokens
                        ? `${Math.round(Math.max(0, Math.min(1, h.cachedTokens / h.inputTokens)) * 100)}%`
                        : '—'}
                    </span>
                  </>
                )}
              </button>
              {selection?.row && selected?.hour === h.hour && detail}
            </Fragment>
          ))}
        </div>
      )}
    </section>
  );
}
