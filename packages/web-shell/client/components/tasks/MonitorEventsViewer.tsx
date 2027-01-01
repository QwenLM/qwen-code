/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { DaemonSessionMonitorTaskStatus } from '@qwen-code/sdk/daemon';
import {
  ArrowDownToLineIcon,
  CheckIcon,
  CopyIcon,
  PauseIcon,
  SearchIcon,
  XIcon,
} from 'lucide-react';
import { useCopiedFlash } from '../../hooks/useCopiedFlash';
import { useI18n } from '../../i18n';
import { writeClipboardText } from '../../utils/clipboard';
import { formatRuntime } from '../../utils/formatRuntime';
import { sanitizeControlChars } from '../messages/toolFormatting';
import { Button } from '../ui/button';
import {
  buildStableEventKeys,
  formatClockTime,
  MONITOR_QUOTA_WARNING_RATIO,
  splitHighlightParts,
} from './task-runtime-format';
import styles from './tasks-detail.module.css';

const AUTO_FOLLOW_BOTTOM_SLOP_PX = 24;

export function MonitorEventsViewer({
  task,
  liveRuntimeMs,
  eventsLoadFailed = false,
  eventsRetrying = false,
  onRetryEvents,
}: {
  task: DaemonSessionMonitorTaskStatus;
  liveRuntimeMs: number;
  eventsLoadFailed?: boolean;
  eventsRetrying?: boolean;
  onRetryEvents?: () => void;
}) {
  const { t, language } = useI18n();
  const [filterQuery, setFilterQuery] = useState('');
  const [autoFollow, setAutoFollow] = useState(true);
  const [copied, flashCopied] = useCopiedFlash(1500);
  const listRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    setFilterQuery('');
    setAutoFollow(true);
  }, [task.id]);

  const running = task.status === 'running';
  const maxEvents = task.maxEvents;
  const hasQuota =
    maxEvents !== undefined && Number.isFinite(maxEvents) && maxEvents > 0;
  const quotaRatio = hasQuota
    ? Math.min(1, Math.max(0, task.eventCount / maxEvents))
    : 0;
  const quotaTone =
    quotaRatio >= 1
      ? 'danger'
      : quotaRatio >= MONITOR_QUOTA_WARNING_RATIO
        ? 'warning'
        : 'normal';

  const hasIdleTimeout =
    running &&
    task.idleTimeoutMs !== undefined &&
    Number.isFinite(task.idleTimeoutMs) &&
    task.idleTimeoutMs > 0;
  const elapsedSinceSync = Math.max(0, liveRuntimeMs - task.runtimeMs);
  const sinceLastEventMs =
    task.eventCount > 0 && task.lastEventTime > 0
      ? Math.min(
          Math.max(0, task.startTime + task.runtimeMs - task.lastEventTime) +
            elapsedSinceSync,
          Math.max(0, liveRuntimeMs),
        )
      : liveRuntimeMs;
  const idleRemainingMs = hasIdleTimeout
    ? Math.max(0, task.idleTimeoutMs! - sinceLastEventMs)
    : undefined;

  const events = task.recentEvents;
  const normalizedQuery = filterQuery.trim().toLowerCase();
  const filteredEvents = useMemo(() => {
    if (!events) return [];
    if (!normalizedQuery) return events;
    return events.filter((ev) =>
      sanitizeControlChars(ev.line).toLowerCase().includes(normalizedQuery),
    );
  }, [events, normalizedQuery]);
  const eventKeys = useMemo(
    () => buildStableEventKeys(filteredEvents),
    [filteredEvents],
  );

  useEffect(() => {
    if (!autoFollow || !listRef.current) return;
    listRef.current.scrollTop = listRef.current.scrollHeight;
  }, [autoFollow, task.eventCount, filteredEvents]);

  const handleScroll = useCallback(() => {
    const el = listRef.current;
    if (!el) return;
    const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    if (distanceFromBottom > AUTO_FOLLOW_BOTTOM_SLOP_PX) {
      setAutoFollow(false);
    }
  }, []);

  const handleToggleFollow = useCallback(() => {
    setAutoFollow((prev) => {
      const next = !prev;
      if (next && listRef.current) {
        listRef.current.scrollTop = listRef.current.scrollHeight;
      }
      return next;
    });
  }, []);

  const handleCopyEvents = useCallback(async () => {
    if (filteredEvents.length === 0) return;
    const text = filteredEvents
      .map(
        (ev) =>
          `[${formatClockTime(ev.at, language)}] ${sanitizeControlChars(ev.line)}`,
      )
      .join('\n');
    try {
      await writeClipboardText(text);
      flashCopied();
    } catch {
      // Clipboard access can be denied outside a secure context.
    }
  }, [filteredEvents, flashCopied, language]);

  const showQuotaOrIdleCard =
    hasQuota ||
    hasIdleTimeout ||
    (running && task.eventCount > 0 && task.lastEventTime > 0);

  return (
    <div className={styles.fields}>
      {showQuotaOrIdleCard && (
        <div className={styles.quotaCard} data-monitor-quota-card="true">
          {hasQuota && (
            <div className={styles.quotaBarRow}>
              <div className={styles.quotaHeader}>
                <span className={styles.sectionLabel}>
                  {t('tasks.obs.monitorQuota')}
                </span>
                <span className={styles.sectionMeta}>
                  {t('tasks.obs.monitorQuotaValue', {
                    count: task.eventCount,
                    max: maxEvents,
                  })}{' '}
                  ({Math.round(quotaRatio * 100)}%)
                </span>
              </div>
              <div
                className={styles.quotaTrack}
                role="progressbar"
                aria-label={t('tasks.obs.monitorQuota')}
                aria-valuenow={task.eventCount}
                aria-valuemin={0}
                aria-valuemax={maxEvents}
              >
                <div
                  className={styles.quotaFill}
                  data-tone={quotaTone}
                  style={{ width: `${Math.round(quotaRatio * 100)}%` }}
                />
              </div>
            </div>
          )}
          {(hasIdleTimeout ||
            (running && task.eventCount > 0 && task.lastEventTime > 0)) && (
            <div className={styles.inlineMetrics}>
              {running && task.eventCount > 0 && task.lastEventTime > 0 && (
                <span className={styles.inlineMetric}>
                  <span className={styles.inlineLabel}>
                    {t('tasks.obs.monitorSinceLastEvent')}
                  </span>
                  <span className={styles.inlineValue}>
                    {formatRuntime(sinceLastEventMs)}
                  </span>
                </span>
              )}
              {hasIdleTimeout && idleRemainingMs !== undefined && (
                <span
                  className={styles.inlineMetric}
                  data-monitor-idle-countdown="true"
                >
                  <span className={styles.inlineLabel}>
                    {t('tasks.obs.monitorIdleCountdown')}
                  </span>
                  <span className={styles.inlineValue}>
                    {idleRemainingMs > 0
                      ? t('tasks.obs.monitorIdleRemaining', {
                          remaining: formatRuntime(idleRemainingMs),
                        })
                      : t('tasks.obs.monitorIdleExpiring')}
                  </span>
                </span>
              )}
            </div>
          )}
        </div>
      )}

      <div className={styles.section} data-monitor-events-section="true">
        <div className={styles.sectionHeader}>
          <div className={styles.sectionHeaderLeft}>
            <span className={styles.sectionLabel}>
              {t('tasks.obs.monitorEventsTitle')}
            </span>
            {events && events.length > 0 && (
              <span className={styles.sectionMeta}>
                {t('tasks.obs.monitorEventsCount', { count: events.length })}
              </span>
            )}
          </div>
          {events && events.length > 0 && (
            <div className={styles.toolbarActions}>
              <button
                type="button"
                className={styles.toolbarButton}
                data-active={autoFollow ? 'true' : 'false'}
                aria-pressed={autoFollow}
                onClick={handleToggleFollow}
              >
                {autoFollow ? (
                  <ArrowDownToLineIcon size={12} aria-hidden="true" />
                ) : (
                  <PauseIcon size={12} aria-hidden="true" />
                )}
                {t(
                  autoFollow ? 'tasks.obs.followOn' : 'tasks.obs.followPaused',
                )}
              </button>
              <button
                type="button"
                className={styles.toolbarButton}
                disabled={filteredEvents.length === 0}
                onClick={() => void handleCopyEvents()}
              >
                {copied ? (
                  <CheckIcon size={12} aria-hidden="true" />
                ) : (
                  <CopyIcon size={12} aria-hidden="true" />
                )}
                {t(
                  copied
                    ? 'tasks.obs.monitorEventsCopied'
                    : 'tasks.obs.monitorCopyEvents',
                )}
              </button>
            </div>
          )}
        </div>

        {events && events.length > 0 && (
          <div className={styles.viewerToolbar}>
            <label className={styles.filterInputWrap}>
              <SearchIcon size={12} aria-hidden="true" />
              <input
                type="text"
                className={styles.filterInput}
                value={filterQuery}
                onChange={(event) => setFilterQuery(event.target.value)}
                placeholder={t('tasks.obs.monitorEventsFilterPlaceholder')}
                aria-label={t('tasks.obs.monitorEventsFilterPlaceholder')}
              />
              {filterQuery && (
                <button
                  type="button"
                  className={styles.filterClearBtn}
                  aria-label={t('tasks.obs.filterClear')}
                  onClick={() => setFilterQuery('')}
                >
                  <XIcon size={12} aria-hidden="true" />
                </button>
              )}
            </label>
            {normalizedQuery && (
              <span className={styles.sectionMeta} role="status">
                {t('tasks.obs.monitorEventsFilterMatches', {
                  matched: filteredEvents.length,
                  total: events.length,
                })}
              </span>
            )}
          </div>
        )}

        {events === undefined && task.source ? (
          <div className={styles.fieldValue}>
            {t('tasks.obs.monitorEventsMcp')}
          </div>
        ) : events === undefined && eventsLoadFailed ? (
          <div className={styles.retryRow} role="status">
            <span className={styles.fieldValue}>
              {t('tasks.obs.monitorEventsLoadFailed')}
            </span>
            {onRetryEvents && (
              <Button
                variant="outline"
                size="xs"
                disabled={eventsRetrying}
                onClick={onRetryEvents}
              >
                {t(eventsRetrying ? 'common.loading' : 'common.retry')}
              </Button>
            )}
          </div>
        ) : events === undefined ? (
          <div className={styles.fieldValue}>
            {t(
              task.eventCount > 0
                ? 'tasks.obs.monitorEventsUnsupported'
                : 'tasks.obs.monitorEventsEmpty',
            )}
          </div>
        ) : events.length === 0 ? (
          <div className={styles.fieldValue}>
            {t('tasks.obs.monitorEventsEmpty')}
          </div>
        ) : filteredEvents.length === 0 ? (
          <div className={styles.fieldValue}>
            {t('tasks.obs.monitorEventsFilterEmpty')}
          </div>
        ) : (
          <div
            ref={listRef}
            className={styles.eventsList}
            tabIndex={0}
            role="region"
            aria-label={t('tasks.obs.monitorEventsTitle')}
            onScroll={handleScroll}
          >
            {filteredEvents.map((ev, index) => {
              const safeLine = sanitizeControlChars(ev.line);
              return (
                <div key={eventKeys[index]} className={styles.eventRow}>
                  <span className={styles.eventTime}>
                    {formatClockTime(ev.at, language)}
                  </span>
                  <span className={styles.eventLine}>
                    {normalizedQuery
                      ? splitHighlightParts(safeLine, filterQuery).map(
                          (part, partIdx) =>
                            part.match ? (
                              <mark
                                key={partIdx}
                                className={styles.highlightMark}
                              >
                                {part.text}
                              </mark>
                            ) : (
                              part.text
                            ),
                        )
                      : safeLine}
                  </span>
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}
