/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useEffect, useState } from 'react';
import type {
  DaemonUsageQuotaWindow,
  DaemonUsageQuotaWindowStatus,
} from '@qwen-code/web-shell/daemon-react-sdk';
import { useI18n } from '../../i18n';
import {
  formatQuotaWindowLabel,
  usageErrorsMessages,
  type UsageErrorsMessages,
} from './usage-errors-messages';
import tabStyles from './UsageDashboardTab.module.css';
import styles from './UsageErrorsView.module.css';

const REFRESH_INTERVAL_MS = 60_000;
const UNBOUNDED_OBSERVATION_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_FUTURE_RESET_MS = 31 * 24 * 60 * 60 * 1000;

export function formatQuotaCountdown(
  resetAt: string,
  nowMs: number,
  messages: UsageErrorsMessages,
): string | null {
  const targetMs = Date.parse(resetAt);
  if (!Number.isFinite(targetMs)) return null;
  const remainingMs = targetMs - nowMs;
  if (remainingMs <= 0) return null;
  const totalMinutes = Math.floor(remainingMs / 60_000);
  if (totalMinutes < 1) return messages.lessThanMinute;
  const days = Math.floor(totalMinutes / (24 * 60));
  const hours = Math.floor((totalMinutes % (24 * 60)) / 60);
  const minutes = totalMinutes % 60;
  if (days > 0) {
    return hours > 0
      ? `${days}${messages.durationDays} ${hours}${messages.durationHours}`
      : `${days}${messages.durationDays}`;
  }
  if (hours > 0) {
    return minutes > 0
      ? `${hours}${messages.durationHours} ${minutes}${messages.durationMinutes}`
      : `${hours}${messages.durationHours}`;
  }
  return `${minutes}${messages.durationMinutes}`;
}

function isWindowActiveAt(
  window: DaemonUsageQuotaWindow,
  nowMs: number,
): boolean {
  const observedMs = Date.parse(window.observedAt);
  if (window.resetAt) {
    const resetMs = Date.parse(window.resetAt);
    if (!Number.isFinite(resetMs) || resetMs <= nowMs) return false;
    return (
      !Number.isFinite(observedMs) ||
      resetMs - observedMs <= MAX_FUTURE_RESET_MS
    );
  }
  return (
    Number.isFinite(observedMs) &&
    nowMs - observedMs <= UNBOUNDED_OBSERVATION_TTL_MS
  );
}

function statusLabel(
  status: DaemonUsageQuotaWindowStatus,
  messages: UsageErrorsMessages,
): string {
  switch (status) {
    case 'normal':
      return messages.statusNormal;
    case 'warning':
      return messages.statusWarning;
    case 'critical':
      return messages.statusCritical;
    case 'exhausted':
      return messages.statusExhausted;
    case 'throttled':
      return messages.statusThrottled;
  }
}

export interface UsageQuotaWindowsProps {
  windows?: readonly DaemonUsageQuotaWindow[];
}

export function UsageQuotaWindows({ windows }: UsageQuotaWindowsProps) {
  const { language } = useI18n();
  const messages = usageErrorsMessages[language];
  const [nowMs, setNowMs] = useState(() => Date.now());

  const hasExpiringWindow = Boolean(
    windows?.some((window) => {
      if (window.resetAt) return Number.isFinite(Date.parse(window.resetAt));
      return Number.isFinite(Date.parse(window.observedAt));
    }),
  );

  useEffect(() => {
    if (!hasExpiringWindow) return;
    setNowMs(Date.now());
    let intervalId: number | undefined;

    const start = () => {
      if (intervalId !== undefined) return;
      intervalId = window.setInterval(() => {
        setNowMs(Date.now());
      }, REFRESH_INTERVAL_MS);
    };

    const stop = () => {
      if (intervalId === undefined) return;
      window.clearInterval(intervalId);
      intervalId = undefined;
    };

    const handleVisibility = () => {
      if (document.hidden) {
        stop();
      } else {
        setNowMs(Date.now());
        start();
      }
    };

    if (!document.hidden) {
      start();
    }
    document.addEventListener('visibilitychange', handleVisibility);
    return () => {
      stop();
      document.removeEventListener('visibilitychange', handleVisibility);
    };
  }, [hasExpiringWindow, windows]);

  if (!windows || windows.length === 0) return null;
  const active = windows.filter((window) => isWindowActiveAt(window, nowMs));
  if (active.length === 0) return null;

  return (
    <section
      className={tabStyles.section}
      aria-label={messages.quotaTitle}
      data-testid="usage-quota-windows"
    >
      <h4 className={tabStyles.sectionTitle}>{messages.quotaTitle}</h4>
      <div className={tabStyles.sectionSub}>{messages.quotaSub}</div>
      <div className={styles.quotaList}>
        {active.map((window) => {
          const title = formatQuotaWindowLabel(
            window.window,
            window.label,
            messages,
          );
          const metaParts = [window.provider, window.tier, window.model].filter(
            Boolean,
          );
          const countdown = window.resetAt
            ? formatQuotaCountdown(window.resetAt, nowMs, messages)
            : null;
          const pct =
            window.utilization !== undefined
              ? Math.round(Math.max(0, Math.min(1, window.utilization)) * 100)
              : undefined;
          const unitSuffix =
            window.unit === 'requests'
              ? ` ${messages.unitRequests}`
              : window.unit === 'tokens'
                ? ` ${messages.unitTokens}`
                : '';

          return (
            <div key={window.id} className={styles.quotaItem}>
              <div className={styles.quotaTop}>
                <div className={styles.quotaIdentity}>
                  <span className={styles.quotaLabel}>{title}</span>
                  {metaParts.length > 0 && (
                    <span className={styles.quotaMeta}>
                      <bdi>{metaParts.join(' · ')}</bdi>
                    </span>
                  )}
                </div>
                <div className={styles.quotaRight}>
                  <span
                    className={styles.statusBadge}
                    data-severity={window.status}
                  >
                    {statusLabel(window.status, messages)}
                  </span>
                  {countdown && (
                    <span className={styles.countdown}>
                      {messages.resetsIn(countdown)}
                    </span>
                  )}
                </div>
              </div>
              {pct !== undefined && (
                <>
                  <div
                    className={styles.barTrack}
                    role="progressbar"
                    aria-label={title}
                    aria-valuenow={pct}
                    aria-valuemin={0}
                    aria-valuemax={100}
                  >
                    <div
                      className={styles.quotaBarFill}
                      data-severity={window.status}
                      style={{ width: `${pct}%` }}
                    />
                  </div>
                  <div className={styles.quotaDetail}>
                    <span>{pct}%</span>
                    {window.remaining !== undefined &&
                      window.limit !== undefined && (
                        <span>
                          {messages.remainingOf(
                            window.remaining.toLocaleString(),
                            window.limit.toLocaleString(),
                          )}
                          {unitSuffix}
                        </span>
                      )}
                  </div>
                </>
              )}
            </div>
          );
        })}
      </div>
    </section>
  );
}
