/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  DaemonCleanupCategory,
  DaemonCleanupReport,
  DaemonCleanupRunRequest,
  DaemonCleanupRunResponse,
  DaemonCleanupSnapshot,
  DaemonCleanupStatusResponse,
} from '@qwen-code/web-shell/daemon-react-sdk';
import { useI18n } from '../../i18n';
import {
  formatBytes,
  formatCount,
  formatDurationMs,
} from './daemon-status-format';
import { Card, Row, enumLabel } from './daemon-status-ui';
import styles from './DaemonCleanupSection.module.css';

const DEFAULT_CATEGORIES: readonly DaemonCleanupCategory[] = [
  'tool-results',
  'updates',
  'agent-worktrees',
];

export interface DaemonCleanupClient {
  getDaemonCleanupStatus?: (
    signal?: AbortSignal,
  ) => Promise<DaemonCleanupStatusResponse>;
  runDaemonCleanup?: (
    request?: DaemonCleanupRunRequest,
    signal?: AbortSignal,
  ) => Promise<DaemonCleanupRunResponse>;
}

function cleanupErrorCode(error: unknown): string | undefined {
  if (typeof error === 'object' && error !== null) {
    const body = (error as { body?: unknown }).body;
    if (typeof body === 'object' && body !== null && !Array.isArray(body)) {
      const code = (body as Record<string, unknown>)['code'];
      if (typeof code === 'string') return code;
    }
    const code = (error as { code?: unknown }).code;
    if (typeof code === 'string') return code;
  }
  return undefined;
}

function cleanupErrorStatus(error: unknown): number | undefined {
  if (typeof error === 'object' && error !== null) {
    const status = (error as { status?: unknown }).status;
    if (typeof status === 'number') return status;
  }
  return undefined;
}

function categoryLabel(
  t: (key: string) => string,
  category: DaemonCleanupCategory,
): string {
  return enumLabel(t, 'daemon.cleanup.category', category);
}

export function DaemonCleanupStatusRows({
  cleanup,
}: {
  cleanup: DaemonCleanupSnapshot;
}) {
  const { t } = useI18n();
  const lastRun = cleanup.lastRun;
  return (
    <div data-daemon-cleanup-status>
      <Row
        label={t('daemon.cleanup.enabled')}
        value={
          cleanup.enabled
            ? t('daemon.cleanup.enabledOn')
            : t('daemon.cleanup.enabledOff')
        }
      />
      <Row
        label={t('daemon.cleanup.state')}
        value={
          cleanup.running
            ? t('daemon.cleanup.stateRunning')
            : t('daemon.cleanup.stateIdle')
        }
      />
      <Row
        label={t('daemon.cleanup.interval')}
        value={formatDurationMs(cleanup.intervalMs)}
      />
      <Row
        label={t('daemon.cleanup.lastRun')}
        value={
          lastRun
            ? t('daemon.cleanup.lastRunValue', {
                reason: enumLabel(t, 'daemon.cleanup.reason', lastRun.reason),
                finishedAt: lastRun.finishedAt,
              })
            : t('daemon.cleanup.neverRun')
        }
      />
      {lastRun && (
        <>
          <Row
            label={t('daemon.cleanup.removed')}
            value={formatCount(lastRun.totalRemoved)}
          />
          <Row
            label={t('daemon.cleanup.reclaimed')}
            value={formatBytes(lastRun.totalReclaimedBytes)}
          />
          <Row
            label={t('daemon.cleanup.errors')}
            value={formatCount(lastRun.totalErrors)}
          />
        </>
      )}
    </div>
  );
}

export function DaemonCleanupStatusSummary({
  cleanup,
}: {
  cleanup: DaemonCleanupSnapshot;
}) {
  const { t } = useI18n();
  return (
    <div className={styles.cleanupSummaryBlock} data-daemon-disk-cleanup>
      <div className={styles.cleanupSectionTitle}>
        {t('daemon.cleanup.title')}
      </div>
      <DaemonCleanupStatusRows cleanup={cleanup} />
    </div>
  );
}

function CleanupReportDetails({ report }: { report: DaemonCleanupReport }) {
  const { t } = useI18n();
  return (
    <div
      className={styles.cleanupReport}
      data-daemon-cleanup-report
      data-dry-run={report.dryRun ? 'true' : 'false'}
    >
      <div className={styles.cleanupSubTitle}>
        {t(
          report.dryRun
            ? 'daemon.cleanup.previewTitle'
            : 'daemon.cleanup.resultTitle',
        )}
      </div>
      <div className={styles.cleanupReportSummary} data-daemon-cleanup-summary>
        {t('daemon.cleanup.summary', {
          removed: formatCount(report.totalRemoved),
          bytes: formatBytes(report.totalReclaimedBytes),
          errors: formatCount(report.totalErrors),
        })}
      </div>
      <ul className={styles.cleanupCategoryList}>
        {report.categories.map((entry) => (
          <li
            key={entry.category}
            className={styles.cleanupCategoryResult}
            data-daemon-cleanup-result={entry.category}
          >
            <span className={styles.cleanupCategoryName}>
              {categoryLabel(t, entry.category)}
            </span>
            <span className={styles.cleanupCategoryMeta}>
              {t('daemon.cleanup.summary', {
                removed: formatCount(entry.removed),
                bytes: formatBytes(entry.reclaimedBytes),
                errors: formatCount(entry.errors),
              })}
            </span>
            {entry.skipped && (
              <span className={styles.cleanupSkipped}>
                {t('daemon.cleanup.skipped', {
                  reason: entry.skipReason ?? '',
                })}
              </span>
            )}
          </li>
        ))}
      </ul>
    </div>
  );
}

export function DaemonCleanupSection({
  cleanup,
  client,
  onCleanupComplete,
  onOpenWorktrees,
}: {
  cleanup?: DaemonCleanupSnapshot;
  client?: DaemonCleanupClient;
  onCleanupComplete?: () => void;
  onOpenWorktrees?: () => void;
}) {
  const { t } = useI18n();
  const [latestStatus, setLatestStatus] = useState<
    DaemonCleanupSnapshot | undefined
  >();
  const [serverCategories, setServerCategories] = useState<
    readonly DaemonCleanupCategory[] | null
  >(null);
  const [selected, setSelected] = useState<Set<DaemonCleanupCategory>>(
    () => new Set(DEFAULT_CATEGORIES),
  );
  const [busyAction, setBusyAction] = useState<'dry-run' | 'run' | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [previewReport, setPreviewReport] =
    useState<DaemonCleanupReport | null>(null);
  const [resultReport, setResultReport] = useState<DaemonCleanupReport | null>(
    null,
  );
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const busyRef = useRef(false);
  const userEditedSelectionRef = useRef(false);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    setLatestStatus(undefined);
  }, [cleanup]);

  const hasCleanup = cleanup !== undefined;

  useEffect(() => {
    if (!hasCleanup || !client?.getDaemonCleanupStatus) return undefined;
    const controller = new AbortController();
    let active = true;
    void client
      .getDaemonCleanupStatus(controller.signal)
      .then((response) => {
        if (!active) return;
        setServerCategories(response.categories);
        if (!userEditedSelectionRef.current) {
          setSelected(new Set(response.categories));
        }
        setLatestStatus(response.cleanupStatus);
      })
      .catch((error: unknown) => {
        if (!active || controller.signal.aborted) return;
        const code = cleanupErrorCode(error);
        const status = cleanupErrorStatus(error);
        if (
          code === 'cleanup_connection_unsupported' ||
          (code === undefined && status === 403)
        ) {
          setErrorMessage(t('daemon.cleanup.errorPermission'));
        }
      });
    return () => {
      active = false;
      controller.abort();
    };
  }, [hasCleanup, client, t]);

  const effectiveCleanup = latestStatus ?? cleanup;
  const categories = serverCategories ?? DEFAULT_CATEGORIES;
  const selectedCategories = categories.filter((category) =>
    selected.has(category),
  );
  const isRunning =
    busyAction !== null ||
    effectiveCleanup?.running === true ||
    cleanup?.running === true;
  const canRun = typeof client?.runDaemonCleanup === 'function' && !isRunning;

  const toggleCategory = (category: DaemonCleanupCategory) => {
    userEditedSelectionRef.current = true;
    setConfirming(false);
    setPreviewReport(null);
    setErrorMessage(null);
    setSelected((current) => {
      const next = new Set(current);
      if (next.has(category)) {
        next.delete(category);
      } else {
        next.add(category);
      }
      return next;
    });
  };

  const classifyError = useCallback(
    (error: unknown): string => {
      const code = cleanupErrorCode(error);
      const status = cleanupErrorStatus(error);
      if (
        code === 'cleanup_connection_unsupported' ||
        (code === undefined && status === 403)
      ) {
        return t('daemon.cleanup.errorPermission');
      }
      if (
        code === 'cleanup_in_progress' ||
        (code === undefined && status === 409)
      ) {
        return t('daemon.cleanup.errorInProgress');
      }
      return t('daemon.cleanup.errorGeneric', {
        error: error instanceof Error ? error.message : String(error),
      });
    },
    [t],
  );

  const runCleanup = async (dryRun: boolean) => {
    if (busyRef.current || !canRun || !client?.runDaemonCleanup) return;
    if (selectedCategories.length === 0) {
      setErrorMessage(t('daemon.cleanup.selectAtLeastOne'));
      return;
    }
    busyRef.current = true;
    setBusyAction(dryRun ? 'dry-run' : 'run');
    setConfirming(false);
    setErrorMessage(null);
    try {
      const response = await client.runDaemonCleanup({
        dryRun,
        categories: [...selectedCategories],
      });
      if (!mountedRef.current) return;
      setLatestStatus(response.cleanupStatus);
      if (dryRun) {
        setPreviewReport(response.cleanup);
      } else {
        setPreviewReport(null);
        setResultReport(response.cleanup);
        onCleanupComplete?.();
      }
    } catch (error: unknown) {
      if (!mountedRef.current) return;
      setErrorMessage(classifyError(error));
    } finally {
      busyRef.current = false;
      if (mountedRef.current) {
        setBusyAction(null);
      }
    }
  };

  if (!effectiveCleanup) return null;

  return (
    <Card title={t('daemon.cleanup.title')}>
      <div data-daemon-cleanup-section>
        <DaemonCleanupStatusRows cleanup={effectiveCleanup} />
        {client?.runDaemonCleanup && (
          <div className={styles.cleanupControls}>
            <fieldset className={styles.cleanupFieldset}>
              <legend className={styles.cleanupSubTitle}>
                {t('daemon.cleanup.categories')}
              </legend>
              <div className={styles.cleanupCategoryList}>
                {categories.map((category) => (
                  <label
                    key={category}
                    className={styles.cleanupCategoryOption}
                  >
                    <input
                      type="checkbox"
                      checked={selected.has(category)}
                      disabled={isRunning}
                      onChange={() => toggleCategory(category)}
                      data-daemon-cleanup-category={category}
                    />
                    <span>{categoryLabel(t, category)}</span>
                  </label>
                ))}
              </div>
            </fieldset>
            <div className={styles.cleanupActions}>
              <button
                type="button"
                className={styles.cleanupButton}
                disabled={!canRun || selectedCategories.length === 0}
                onClick={() => void runCleanup(true)}
                data-daemon-cleanup-dry-run
              >
                {busyAction === 'dry-run'
                  ? t('daemon.cleanup.dryRunning')
                  : t('daemon.cleanup.dryRun')}
              </button>
              <button
                type="button"
                className={styles.cleanupButton}
                disabled={!canRun || selectedCategories.length === 0}
                onClick={() => {
                  if (!canRun) return;
                  if (selectedCategories.length === 0) {
                    setErrorMessage(t('daemon.cleanup.selectAtLeastOne'));
                    return;
                  }
                  setErrorMessage(null);
                  setConfirming(true);
                }}
                data-daemon-cleanup-run
              >
                {busyAction === 'run'
                  ? t('daemon.cleanup.runBusy')
                  : t('daemon.cleanup.run')}
              </button>
            </div>
            {confirming && (
              <div
                className={styles.cleanupConfirm}
                role="group"
                aria-label={t('daemon.cleanup.confirmTitle')}
                data-daemon-cleanup-confirm
              >
                <div className={styles.cleanupConfirmTitle}>
                  {t('daemon.cleanup.confirmTitle')}
                </div>
                <p className={styles.cleanupConfirmBody}>
                  {t('daemon.cleanup.confirmBody')}
                </p>
                {previewReport && (
                  <p className={styles.cleanupConfirmBody}>
                    {t('daemon.cleanup.confirmDryRun', {
                      bytes: formatBytes(previewReport.totalReclaimedBytes),
                      removed: formatCount(previewReport.totalRemoved),
                    })}
                  </p>
                )}
                <div className={styles.cleanupActions}>
                  <button
                    type="button"
                    className={styles.cleanupConfirmButton}
                    disabled={!canRun}
                    onClick={() => void runCleanup(false)}
                    data-daemon-cleanup-confirm-run
                  >
                    {t('daemon.cleanup.confirmButton')}
                  </button>
                  <button
                    type="button"
                    className={styles.cleanupButton}
                    onClick={() => setConfirming(false)}
                    data-daemon-cleanup-cancel
                  >
                    {t('daemon.cleanup.cancel')}
                  </button>
                </div>
              </div>
            )}
            {errorMessage && (
              <div
                className={styles.cleanupError}
                role="alert"
                data-daemon-cleanup-error
              >
                {errorMessage}
              </div>
            )}
          </div>
        )}
        {!client?.runDaemonCleanup && errorMessage && (
          <div
            className={styles.cleanupError}
            role="alert"
            data-daemon-cleanup-error
          >
            {errorMessage}
          </div>
        )}
        <div className={styles.cleanupScopeRow}>
          <p className={styles.cleanupScopeNote} data-daemon-cleanup-scope-note>
            {t('daemon.cleanup.scopeNote')}
          </p>
          {onOpenWorktrees && (
            <button
              type="button"
              className={styles.cleanupButton}
              onClick={onOpenWorktrees}
              data-daemon-cleanup-worktrees-shortcut
            >
              {t('daemon.cleanup.worktreesShortcut')}
            </button>
          )}
        </div>
        {previewReport && <CleanupReportDetails report={previewReport} />}
        {resultReport && resultReport !== previewReport && (
          <CleanupReportDetails report={resultReport} />
        )}
      </div>
    </Card>
  );
}
