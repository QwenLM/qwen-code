/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { RefreshCwIcon } from 'lucide-react';
import { useI18n } from '../../i18n';
import { formatRelativeTime } from '../../utils/formatRelativeTime';
import { watchRefresh } from './watch-refresh-i18n';
import styles from './WatchRefresh.module.css';

export interface WatchRefreshProps {
  /** True while a watch-list request for the current workspaces is in flight. */
  refreshing: boolean;
  /** Whether the current watch list has finished loading at least once. */
  loaded: boolean;
  /** First error of the latest attempt, or null when it succeeded. */
  error: string | null;
  /** Epoch ms of the last fully successful watch-list sync, or null. */
  lastSyncedAt: number | null;
  /** Trigger a manual refresh/retry. The hook deduplicates concurrent calls. */
  onRefresh: () => void | Promise<unknown>;
  disabled?: boolean;
  className?: string;
}

function fill(template: string, values: Record<string, string>): string {
  let text = template;
  for (const [key, value] of Object.entries(values)) {
    text = text.split(`{${key}}`).join(value);
  }
  return text;
}

export function WatchRefresh({
  refreshing,
  loaded,
  error,
  lastSyncedAt,
  onRefresh,
  disabled = false,
  className,
}: WatchRefreshProps) {
  const { t, language } = useI18n();
  const labels = watchRefresh[language];
  const syncedAt =
    lastSyncedAt !== null
      ? formatRelativeTime(new Date(lastSyncedAt).toISOString(), t)
      : null;
  const buttonLabel = refreshing
    ? error
      ? labels.retrying
      : labels.refreshing
    : error
      ? labels.retry
      : labels.refresh;
  const statusText = error
    ? syncedAt !== null
      ? fill(labels.statusFailedWithLastSync, {
          error,
          time: syncedAt,
        })
      : fill(labels.statusFailedNoSync, { error })
    : syncedAt !== null
      ? fill(labels.statusSynced, { time: syncedAt })
      : loaded
        ? labels.statusNeverSynced
        : labels.statusLoading;

  return (
    <div
      className={className ? `${styles.refresh} ${className}` : styles.refresh}
      role="group"
      aria-label={labels.refreshAria}
      data-testid="watch-refresh"
    >
      <button
        type="button"
        className={styles.button}
        onClick={() => void onRefresh()}
        disabled={disabled || refreshing}
        aria-busy={refreshing || undefined}
        title={labels.scopeHint}
        data-testid="watch-refresh-button"
      >
        <RefreshCwIcon
          size={14}
          className={refreshing ? styles.spinning : undefined}
          aria-hidden="true"
        />
        <span>{buttonLabel}</span>
      </button>
      <span
        role="status"
        aria-live="polite"
        className={
          error ? `${styles.status} ${styles.statusError}` : styles.status
        }
        title={error ? `${labels.scopeHint} ${error}` : labels.scopeHint}
        data-testid="watch-refresh-status"
      >
        {statusText}
      </span>
    </div>
  );
}
