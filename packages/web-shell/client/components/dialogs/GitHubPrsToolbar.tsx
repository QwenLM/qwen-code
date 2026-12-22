/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useEffect, useState, type ReactNode } from 'react';
import { AlertCircleIcon, RefreshCwIcon } from 'lucide-react';
import { useI18n } from '../../i18n';
import { timeAgo } from '../../utils/timeAgo';
import styles from './GitHubPrsDialog.module.css';

export interface PrsLoadError {
  kind: 'cli_unavailable' | 'failed';
  detail?: string;
}

// Older daemons echoed this canned sentence alongside the
// `github_cli_unavailable` code; the localized guidance already carries it.
const LEGACY_CLI_UNAVAILABLE_GUIDANCE =
  'The GitHub CLI (gh) is not installed on the daemon host; install it and run `gh auth login`.';

export function parsePrsLoadError(err: unknown): PrsLoadError {
  const body =
    err && typeof err === 'object' && 'body' in err
      ? (err as { body?: unknown }).body
      : undefined;
  const record =
    body && typeof body === 'object'
      ? (body as { code?: unknown; error?: unknown })
      : undefined;
  const code = typeof record?.code === 'string' ? record.code : undefined;
  const rawDetail =
    typeof record?.error === 'string' ? record.error.trim() : '';
  const detail =
    rawDetail.length > 0 && rawDetail !== LEGACY_CLI_UNAVAILABLE_GUIDANCE
      ? rawDetail
      : undefined;
  if (code === 'github_cli_unavailable') {
    return { kind: 'cli_unavailable', detail };
  }
  return { kind: 'failed', detail };
}

interface GitHubPrsToolbarProps {
  fetchedAt?: number;
  refreshing: boolean;
  refreshError: PrsLoadError | null;
  canRefresh: boolean;
  onRefresh: () => void;
  leadingAction?: ReactNode;
}

const UPDATED_AT_TICK_MS = 30_000;

export function GitHubPrsToolbar({
  fetchedAt,
  refreshing,
  refreshError,
  canRefresh,
  onRefresh,
  leadingAction,
}: GitHubPrsToolbarProps) {
  const { t, language } = useI18n();
  const hasTimestamp =
    typeof fetchedAt === 'number' && Number.isFinite(fetchedAt);
  const showToolbar =
    canRefresh ||
    hasTimestamp ||
    (leadingAction !== undefined && leadingAction !== null);
  const [nowSec, setNowSec] = useState(() => Date.now() / 1000);

  useEffect(() => {
    if (!hasTimestamp) return;
    setNowSec(Date.now() / 1000);
    const timer = window.setInterval(() => {
      setNowSec(Date.now() / 1000);
    }, UPDATED_AT_TICK_MS);
    return () => window.clearInterval(timer);
  }, [fetchedAt, hasTimestamp]);

  return (
    <>
      {showToolbar && (
        <div className={styles.toolbar} data-testid="github-prs-toolbar">
          {leadingAction}
          <span
            className={styles.toolbarMeta}
            data-testid="github-prs-updated-at"
          >
            {hasTimestamp
              ? t('githubPrs.updatedAt', {
                  time: timeAgo(fetchedAt / 1000, nowSec, language),
                })
              : null}
          </span>
          {canRefresh && (
            <button
              type="button"
              className={styles.toolbarButton}
              onClick={onRefresh}
              disabled={refreshing}
              aria-busy={refreshing || undefined}
              data-testid="github-prs-refresh"
            >
              <RefreshCwIcon
                size={13}
                className={refreshing ? styles.spinIcon : undefined}
                aria-hidden="true"
              />
              <span>
                {refreshing
                  ? t('githubPrs.refreshing')
                  : t('githubPrs.refresh')}
              </span>
            </button>
          )}
        </div>
      )}
      {refreshError && (
        <div
          className={styles.refreshErrorBanner}
          role="alert"
          data-testid="github-prs-refresh-error"
        >
          <div className={styles.refreshErrorBody}>
            <AlertCircleIcon
              size={15}
              className={styles.errorIcon}
              aria-hidden="true"
            />
            <div className={styles.refreshErrorText}>
              <span className={styles.refreshErrorTitle}>
                {refreshError.kind === 'cli_unavailable'
                  ? t('githubPrs.cliUnavailable')
                  : t('githubPrs.refreshFailed')}
              </span>
              {refreshError.detail && (
                <span
                  className={styles.errorDetail}
                  data-testid="github-prs-error-detail"
                >
                  {refreshError.detail}
                </span>
              )}
            </div>
          </div>
          <button
            type="button"
            className={styles.retryButton}
            onClick={onRefresh}
            disabled={refreshing}
            aria-busy={refreshing || undefined}
            data-testid="github-prs-retry"
          >
            {t('githubPrs.retry')}
          </button>
        </div>
      )}
    </>
  );
}

interface GitHubPrsErrorStateProps {
  error: PrsLoadError;
  onRetry: () => void;
}

export function GitHubPrsErrorState({
  error,
  onRetry,
}: GitHubPrsErrorStateProps) {
  const { t } = useI18n();
  return (
    <div
      className={styles.errorState}
      role="alert"
      data-testid="github-prs-error-state"
    >
      <p className={styles.errorTitle}>
        {error.kind === 'cli_unavailable'
          ? t('githubPrs.cliUnavailable')
          : t('githubPrs.error')}
      </p>
      {error.detail && (
        <p className={styles.errorDetail} data-testid="github-prs-error-detail">
          {error.detail}
        </p>
      )}
      <button
        type="button"
        className={styles.retryButton}
        onClick={onRetry}
        data-testid="github-prs-retry"
      >
        {t('githubPrs.retry')}
      </button>
    </div>
  );
}
