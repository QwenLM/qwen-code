/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { useWorkspace } from '@qwen-code/web-shell/daemon-react-sdk';
import type {
  DaemonClient,
  ManagedLocalLogSource,
  ManagedLocalOpsLogsResponse,
  ManagedLocalOpsStatusResponse,
} from '@qwen-code/sdk/daemon';
import { getDaemonToken } from '../../config/daemon';
import { createDaemonRestRequest } from '../../daemon/rest-request.js';
import { useCopiedFlash } from '../../hooks/useCopiedFlash';
import { useI18n } from '../../i18n';
import {
  warnClipboardWriteFailure,
  writeClipboardText,
} from '../../utils/clipboard';
import { redactDiagnosticText } from '../dialogs/daemon-status-export';
import {
  CONTROL_PLANE_CLAIM_BACKLOG_WARN_MS,
  deriveManagedLocalOpsIssues,
  formatManagedBytes,
  formatManagedLocalOpsExportLines,
  useManagedLocalOps,
  type ManagedLocalOpsControllerState,
} from './managed-local-ops-diagnostics';
import { ManagedLocalWorkerCard } from './ManagedLocalWorkerCard';
import { RemoteComputeNodesCard } from './compute-nodes/RemoteComputeNodesCard';
import { isPlaceholderVersion } from '../client-version-mismatch';
import { formatWorkerVersionLabel } from './compute-nodes/personal-worker-workspace-meta';
import { LocalRuntimeResources } from './LocalRuntimeResources';
import styles from './ManagedLocalOpsCard.module.css';

export type {
  ManagedLocalLogSource,
  ManagedLocalOpsLogsResponse,
  ManagedLocalOpsStatusResponse,
} from '@qwen-code/sdk/daemon';
export type ManagedLocalOpsStatus = ManagedLocalOpsStatusResponse;
export type ManagedLocalOpsLogsPayload = ManagedLocalOpsLogsResponse;

export interface ManagedLocalOpsCardProps {
  request?: (path: string, init?: RequestInit) => Promise<Response>;
  refreshKey?: number;
  controller?: ManagedLocalOpsControllerState;
  /**
   * Enables standalone-dialog controls when rendered outside `DaemonStatusDialog`
   * (e.g. `--managed-only` mode): 5s live auto-refresh with Pause/Resume, a top
   * derived Issues summary, and a Copy diagnostics button.
   */
  standalone?: boolean;
  /** Optional update status row injected by standalone local gateways (`--managed-only`). */
  updateSlot?: ReactNode;
}

const DEFAULT_TAIL_LINES = 200;
const STANDALONE_POLL_INTERVAL_MS = 5_000;
const formatBytes = formatManagedBytes;

function overallBadgeClass(status: ManagedLocalOpsStatus['overallStatus']) {
  if (status === 'ok') return styles.badgeOk;
  if (status === 'degraded') return styles.badgeDegraded;
  return styles.badgeError;
}

function javaBadgeClass(status: ManagedLocalOpsStatus['java']['status']) {
  if (status === 'up') return styles.badgeOk;
  if (status === 'degraded') return styles.badgeDegraded;
  return styles.badgeError;
}

function harnessBadgeClass(status: ManagedLocalOpsStatus['harness']['status']) {
  if (status === 'ok') return styles.badgeOk;
  if (status === 'draining' || status === 'degraded')
    return styles.badgeDegraded;
  return styles.badgeError;
}

export function ManagedLocalOpsCard({
  request: injectedRequest,
  refreshKey = 0,
  controller: externalController,
  standalone = false,
  updateSlot,
}: ManagedLocalOpsCardProps) {
  if (injectedRequest) {
    return (
      <ManagedLocalOpsCardBody
        requester={injectedRequest}
        refreshKey={refreshKey}
        externalController={externalController}
        standalone={standalone}
        updateSlot={updateSlot}
      />
    );
  }
  return (
    <ManagedLocalOpsDaemonCard
      refreshKey={refreshKey}
      externalController={externalController}
      standalone={standalone}
      updateSlot={updateSlot}
    />
  );
}

function ManagedLocalOpsDaemonCard({
  refreshKey,
  externalController,
  standalone,
  updateSlot,
}: {
  refreshKey: number;
  externalController?: ManagedLocalOpsControllerState;
  standalone: boolean;
  updateSlot?: ReactNode;
}) {
  const workspace = useWorkspace();
  const daemonClient = (workspace as { client?: DaemonClient }).client;
  const requester = useMemo(
    () =>
      createDaemonRestRequest(
        workspace.baseUrl,
        workspace.token || getDaemonToken(workspace.baseUrl),
        daemonClient,
      ),
    [workspace.baseUrl, workspace.token, daemonClient],
  );
  return (
    <ManagedLocalOpsCardBody
      requester={requester}
      refreshKey={refreshKey}
      externalController={externalController}
      standalone={standalone}
      updateSlot={updateSlot}
    />
  );
}

function ManagedLocalOpsCardBody({
  requester,
  refreshKey,
  externalController,
  standalone,
  updateSlot,
}: {
  requester: (path: string, init?: RequestInit) => Promise<Response>;
  refreshKey: number;
  externalController?: ManagedLocalOpsControllerState;
  standalone: boolean;
  updateSlot?: ReactNode;
}) {
  const { t } = useI18n();
  const [paused, setPaused] = useState(false);
  const [standalonePollKey, setStandalonePollKey] = useState(0);
  const [fleetRefreshKey, setFleetRefreshKey] = useState(0);

  const internalController = useManagedLocalOps({
    enabled: !externalController,
    requester,
    refreshKey,
    pollKey: standalone && !externalController ? standalonePollKey : undefined,
  });
  const activeController = externalController ?? internalController;
  const {
    status,
    loadedAt: statusLoadedAt,
    hidden: unavailable,
    loading,
    error,
    refresh: loadStatus,
  } = activeController;

  const [nowTick, setNowTick] = useState(() => Date.now());
  const [resourcesOpen, setResourcesOpen] = useState(false);
  const [logsOpen, setLogsOpen] = useState(false);
  const [logSource, setLogSource] = useState<ManagedLocalLogSource>('server');
  const [logPayload, setLogPayload] =
    useState<ManagedLocalOpsLogsPayload | null>(null);
  const [logsLoading, setLogsLoading] = useState(false);
  const [logsError, setLogsError] = useState<string | null>(null);
  const [logsCopied, flashLogsCopied] = useCopiedFlash();
  const [diagnosticsCopied, flashDiagnosticsCopied] = useCopiedFlash();

  const shouldAutoPoll =
    standalone && !externalController && !paused && !unavailable;

  useEffect(() => {
    if (!shouldAutoPoll) return undefined;
    const timer = window.setInterval(() => {
      if (typeof document !== 'undefined' && document.hidden) return;
      setStandalonePollKey((k) => k + 1);
    }, STANDALONE_POLL_INTERVAL_MS);
    const onVisibilityChange = () => {
      if (typeof document !== 'undefined' && !document.hidden) {
        setStandalonePollKey((k) => k + 1);
      }
    };
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', onVisibilityChange);
    }
    return () => {
      window.clearInterval(timer);
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', onVisibilityChange);
      }
    };
  }, [shouldAutoPoll]);

  const handleTogglePause = useCallback(() => {
    if (paused) {
      setPaused(false);
      setStandalonePollKey((k) => k + 1);
    } else {
      setPaused(true);
    }
  }, [paused]);

  const handleCopyDiagnostics = useCallback(() => {
    if (!status && !error) return;
    const lines = [
      'Managed Local Runtime Diagnostics',
      `Exported: ${new Date().toISOString()}`,
      ...formatManagedLocalOpsExportLines(status, error, redactDiagnosticText),
    ];
    void writeClipboardText(lines.join('\n')).then(
      flashDiagnosticsCopied,
      warnClipboardWriteFailure,
    );
  }, [status, error, flashDiagnosticsCopied]);

  const logsAbortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    if (statusLoadedAt > 0) {
      setNowTick(statusLoadedAt);
    }
  }, [statusLoadedAt]);

  const loadLogs = useCallback(
    async (source: ManagedLocalLogSource) => {
      logsAbortRef.current?.abort();
      const controller = new AbortController();
      logsAbortRef.current = controller;
      setLogsLoading(true);
      setLogsError(null);
      try {
        const response = await requester(
          `/managed/local/ops/logs?source=${encodeURIComponent(source)}&tailLines=${DEFAULT_TAIL_LINES}`,
          { signal: controller.signal },
        );
        if (controller.signal.aborted) return;
        if (!response.ok) {
          let detail = `HTTP ${response.status}`;
          try {
            const body = (await response.json()) as { error?: string };
            if (body?.error) detail = `${detail} (${body.error})`;
          } catch {
            // Keep HTTP status detail.
          }
          throw new Error(detail);
        }
        const payload = (await response.json()) as ManagedLocalOpsLogsPayload;
        if (controller.signal.aborted) return;
        setLogPayload(payload);
      } catch (err) {
        if (controller.signal.aborted) return;
        setLogPayload(null);
        setLogsError(err instanceof Error ? err.message : String(err));
      } finally {
        if (!controller.signal.aborted) {
          setLogsLoading(false);
        }
      }
    },
    [requester],
  );

  useEffect(() => {
    return () => {
      logsAbortRef.current?.abort();
    };
  }, []);

  const liveTakeoverRemainingMs = useMemo(() => {
    if (!status || !status.takeover.leaseTakeoverActive) return 0;
    const elapsed = Math.max(0, nowTick - statusLoadedAt);
    return Math.max(0, status.takeover.leaseTakeoverRemainingMs - elapsed);
  }, [status, statusLoadedAt, nowTick]);

  const liveTakeoverActive = liveTakeoverRemainingMs > 0;

  const standaloneIssues = useMemo(
    () =>
      standalone
        ? deriveManagedLocalOpsIssues(status, error, false, {
            takeoverRemainingMs: liveTakeoverRemainingMs,
          }).filter((issue) => issue.code !== 'managed_local_ops_fetch_failed')
        : [],
    [standalone, status, error, liveTakeoverRemainingMs],
  );

  useEffect(() => {
    if (!liveTakeoverActive) return undefined;
    const timer = window.setInterval(() => {
      setNowTick(Date.now());
    }, 1_000);
    return () => window.clearInterval(timer);
  }, [liveTakeoverActive]);

  const fleet =
    standalone && (status !== null || unavailable || error !== null) ? (
      <RemoteComputeNodesCard
        request={requester}
        fleetOnly
        refreshKey={fleetRefreshKey}
        pollingPaused={!unavailable && paused}
        expectedClientVersion={[
          status?.runtime?.hostCliVersion,
          status?.runtime?.cliVersion,
        ].find((candidate) => !isPlaceholderVersion(candidate))}
      />
    ) : null;
  if (unavailable) return fleet;

  const formatProcess = (
    pid: number | null,
    alive: boolean | null,
    rssBytes?: number,
  ) => {
    if (pid === null) return t('managedLocalOps.none');
    const base =
      alive === true
        ? t('managedLocalOps.processAlive', { pid })
        : alive === false
          ? t('managedLocalOps.processExited', { pid })
          : t('managedLocalOps.processUnknown', { pid });
    return rssBytes !== undefined ? `${base} · ${formatBytes(rssBytes)}` : base;
  };

  const remainingSeconds = Math.ceil(liveTakeoverRemainingMs / 1_000);
  const componentEntries = status ? Object.entries(status.java.components) : [];
  const componentDetailEntries = status?.java.componentDetails
    ? Object.entries(status.java.componentDetails)
    : [];
  const suspension = status?.harness.suspension;
  const suspensionAlerts = suspension
    ? [
        suspension.revertedAttempts > 0
          ? `reverted=${suspension.revertedAttempts}`
          : null,
        suspension.eligibilityFailures > 0
          ? `eligibility=${suspension.eligibilityFailures}`
          : null,
        suspension.blockedTeardowns > 0
          ? `blockedTeardown=${suspension.blockedTeardowns}`
          : null,
        suspension.openBusyRefusals > 0
          ? `openBusy=${suspension.openBusyRefusals}`
          : null,
        suspension.parkRefusalTotal > 0
          ? `parkRefused=${suspension.parkRefusalTotal}`
          : null,
      ].filter((item): item is string => item !== null)
    : [];
  const runtimeCfg = status?.runtime;
  const backupMeta = status?.storage.backupMeta;
  const controlPlane = status?.controlPlane;
  const hasWorkloadSection = Boolean(
    controlPlane &&
      (controlPlane.workloadUnavailable ||
        controlPlane.sessions ||
        controlPlane.turns ||
        controlPlane.pendingActions !== undefined ||
        controlPlane.recoveryBlockedHeads !== undefined ||
        controlPlane.claimBacklog),
  );
  const blockedTurns = controlPlane?.turns?.recoveryBlocked ?? 0;
  const blockedHeads = controlPlane?.recoveryBlockedHeads ?? 0;
  const hasRecoveryAlerts = blockedTurns > 0 || blockedHeads > 0;
  const dataSourceAlerts = controlPlane?.dataSource
    ? [
        controlPlane.dataSource.waitThreads > 0
          ? `waitThreads=${controlPlane.dataSource.waitThreads}`
          : null,
        controlPlane.dataSource.connectErrors > 0
          ? `connectErrors=${controlPlane.dataSource.connectErrors}`
          : null,
      ].filter((item): item is string => item !== null)
    : [];
  const hasStaleClaimBacklog = Boolean(
    controlPlane?.claimBacklog &&
      controlPlane.claimBacklog.count > 0 &&
      controlPlane.claimBacklog.oldestAgeMs >=
        CONTROL_PLANE_CLAIM_BACKLOG_WARN_MS,
  );

  return (
    <section
      className={styles.panel}
      data-managed-local-ops="true"
      data-view={status && resourcesOpen ? 'resources' : undefined}
      data-daemon-section="managed-local"
      aria-label={t('managedLocalOps.title')}
    >
      <div className={styles.header}>
        <div className={styles.titleBlock}>
          <div className={styles.titleRow}>
            <h3 className={styles.title}>{t('managedLocalOps.title')}</h3>
            {status && (
              <span
                className={`${styles.badge} ${overallBadgeClass(status.overallStatus)}`}
                data-managed-local-ops-status={status.overallStatus}
              >
                {t(`managedLocalOps.status.${status.overallStatus}`)}
              </span>
            )}
            {runtimeCfg?.totalManagedRssBytes !== undefined && (
              <span
                className={`${styles.badge} ${styles.badgeNeutral}`}
                data-managed-local-ops-total-rss="true"
              >
                RSS {formatBytes(runtimeCfg.totalManagedRssBytes)}
              </span>
            )}
          </div>
          <p className={styles.subtitle}>
            {t(
              status?.storage.databaseEngine === 'mysql'
                ? 'managedLocalOps.subtitleMysql'
                : 'managedLocalOps.subtitle',
            )}
          </p>
        </div>
        <div className={styles.headerActions}>
          {standalone && (
            <>
              <button
                type="button"
                className={styles.button}
                data-managed-local-copy-diagnostics="true"
                disabled={!status && !error}
                onClick={handleCopyDiagnostics}
              >
                {diagnosticsCopied
                  ? t('managedLocalOps.copiedDiagnostics')
                  : t('managedLocalOps.copyDiagnostics')}
              </button>
              {!externalController && (
                <button
                  type="button"
                  className={`${styles.button} ${paused ? styles.buttonActive : ''}`}
                  data-managed-local-pause-toggle="true"
                  aria-pressed={paused}
                  onClick={handleTogglePause}
                >
                  {paused
                    ? t('managedLocalOps.resumeRefresh')
                    : t('managedLocalOps.pauseRefresh')}
                </button>
              )}
            </>
          )}
          <button
            type="button"
            className={styles.button}
            data-managed-local-ops-refresh="true"
            disabled={loading}
            onClick={() => {
              if (standalone) setFleetRefreshKey((key) => key + 1);
              void loadStatus();
            }}
          >
            {loading
              ? t('managedLocalOps.refreshing')
              : t('managedLocalOps.refresh')}
          </button>
        </div>
      </div>

      {error && (
        <div className={styles.errorBanner} role="alert">
          {t('managedLocalOps.loadFailed')}: {error}
        </div>
      )}

      {updateSlot && (
        <div data-managed-local-ops-update="true">{updateSlot}</div>
      )}

      {standalone && standaloneIssues.length > 0 && (
        <div
          className={styles.issuesPanel}
          role="region"
          aria-label={t('managedLocalOps.issues.title')}
          data-managed-local-issues="true"
        >
          <div className={styles.issuesTitle}>
            {t('managedLocalOps.issues.title')}
          </div>
          <ul className={styles.issuesList}>
            {standaloneIssues.map((issue) => (
              <li
                key={issue.code}
                className={styles.issueItem}
                data-managed-local-issue={issue.code}
              >
                <span
                  className={`${styles.badge} ${
                    issue.severity === 'error'
                      ? styles.badgeError
                      : styles.badgeDegraded
                  }`}
                >
                  {t(`managedLocalOps.issues.severity.${issue.severity}`)}
                </span>
                <span className={styles.issueMessage}>{issue.message}</span>
              </li>
            ))}
          </ul>
        </div>
      )}

      {!status && loading && !error && (
        <div className={styles.muted}>{t('managedLocalOps.loading')}</div>
      )}

      {status && (
        <>
          <LocalRuntimeResources
            request={requester}
            open={resourcesOpen}
            onOpenChange={setResourcesOpen}
          />
          <ManagedLocalWorkerCard request={requester} />
          {liveTakeoverActive && (
            <div
              className={styles.takeoverBanner}
              role="status"
              data-managed-local-ops-takeover="settling"
            >
              {t('managedLocalOps.takeover.banner', {
                remaining: remainingSeconds,
                workers: status.takeover.adoptableWorkers,
              })}
            </div>
          )}

          <div className={styles.grid}>
            <div className={styles.subcard}>
              <div className={styles.subcardTitle}>
                <span>{t('managedLocalOps.java.title')}</span>
                <span
                  className={`${styles.badge} ${javaBadgeClass(status.java.status)}`}
                >
                  {t(`managedLocalOps.java.status.${status.java.status}`)}
                </span>
              </div>
              <div className={styles.row}>
                <span className={styles.rowLabel}>
                  {t('managedLocalOps.java.readiness')}
                </span>
                <span className={styles.rowValue}>
                  {status.java.actuatorStatus ??
                    (status.java.httpStatus !== null
                      ? `HTTP ${status.java.httpStatus}`
                      : t('managedLocalOps.none'))}
                </span>
              </div>
              <div className={styles.row}>
                <span className={styles.rowLabel}>
                  {t('managedLocalOps.java.latency')}
                </span>
                <span className={styles.rowValue}>
                  {t('managedLocalOps.java.latencyValue', {
                    ms: status.java.latencyMs,
                  })}
                </span>
              </div>
              <div className={styles.row}>
                <span className={styles.rowLabel}>
                  {t('managedLocalOps.java.process')}
                </span>
                <span className={styles.rowValue}>
                  {formatProcess(
                    status.java.pid,
                    status.java.pidAlive,
                    status.java.rssBytes,
                  )}
                </span>
              </div>
              {componentEntries.length > 0 && (
                <div className={styles.row}>
                  <span className={styles.rowLabel}>
                    {t('managedLocalOps.java.components')}
                  </span>
                  <span className={styles.rowValue}>
                    {componentEntries
                      .map(([name, val]) => `${name}=${val}`)
                      .join(', ')}
                  </span>
                </div>
              )}
              {componentDetailEntries.map(([name, detail]) => (
                <div
                  key={name}
                  className={styles.detailNote}
                  data-managed-local-component-detail={name}
                >
                  {name}: {detail}
                </div>
              ))}
              {controlPlane?.jvm && (
                <div className={styles.row} data-managed-local-jvm="true">
                  <span className={styles.rowLabel}>
                    {t('managedLocalOps.java.jvmHeap')}
                  </span>
                  <span className={styles.rowValue}>
                    {`${
                      controlPlane.jvm.heapMaxBytes !== null
                        ? `${formatBytes(controlPlane.jvm.heapUsedBytes)} / ${formatBytes(controlPlane.jvm.heapMaxBytes)}`
                        : formatBytes(controlPlane.jvm.heapUsedBytes)
                    } · ${t('managedLocalOps.java.jvmMeta', {
                      threads: controlPlane.jvm.liveThreads,
                      gcCount: controlPlane.jvm.gcCount,
                      gcTimeMs: controlPlane.jvm.gcTimeMs,
                    })}`}
                  </span>
                </div>
              )}
              {controlPlane?.dataSource && (
                <div
                  className={styles.row}
                  data-managed-local-datasource="true"
                >
                  <span className={styles.rowLabel}>
                    {t('managedLocalOps.java.dbPool')}
                  </span>
                  <span className={styles.rowValue}>
                    {t('managedLocalOps.java.dbPoolValue', {
                      active: controlPlane.dataSource.active,
                      idle: controlPlane.dataSource.idle,
                      max: controlPlane.dataSource.maxActive,
                    })}
                  </span>
                </div>
              )}
              {dataSourceAlerts.length > 0 && (
                <div
                  className={styles.warningNote}
                  data-managed-local-datasource-alerts="true"
                >
                  {t('managedLocalOps.java.dbPoolAlerts')}:{' '}
                  {dataSourceAlerts.join(', ')}
                </div>
              )}
              {status.java.error && (
                <div className={styles.errorBanner}>{status.java.error}</div>
              )}
            </div>

            <div className={styles.subcard}>
              <div className={styles.subcardTitle}>
                <span>{t('managedLocalOps.harness.title')}</span>
                <span
                  className={`${styles.badge} ${harnessBadgeClass(status.harness.status)}`}
                >
                  {t(`managedLocalOps.harness.status.${status.harness.status}`)}
                </span>
              </div>
              <div className={styles.row}>
                <span className={styles.rowLabel}>
                  {t('managedLocalOps.harness.state')}
                </span>
                <span className={styles.rowValue}>
                  {status.harness.state ?? t('managedLocalOps.none')}
                </span>
              </div>
              <div className={styles.row}>
                <span className={styles.rowLabel}>
                  {t('managedLocalOps.harness.pollStatus')}
                </span>
                <span className={styles.rowValue}>
                  {status.harness.pollStatus ?? t('managedLocalOps.none')}
                </span>
              </div>
              <div className={styles.row}>
                <span className={styles.rowLabel}>
                  {t('managedLocalOps.java.process')}
                </span>
                <span className={styles.rowValue}>
                  {formatProcess(
                    status.harness.pid,
                    status.harness.pidAlive,
                    status.harness.rssBytes,
                  )}
                </span>
              </div>
              {status.harness.lastPollAt && (
                <div className={styles.row}>
                  <span className={styles.rowLabel}>
                    {t('managedLocalOps.harness.lastPoll')}
                  </span>
                  <span className={styles.rowValue}>
                    {new Date(status.harness.lastPollAt).toLocaleTimeString()}
                  </span>
                </div>
              )}
              {suspension && (
                <div
                  className={styles.row}
                  data-managed-local-harness-suspension="true"
                >
                  <span className={styles.rowLabel}>
                    {t('managedLocalOps.harness.suspension')}
                  </span>
                  <span className={styles.rowValue}>
                    {suspension.coldOpens > 0
                      ? t('managedLocalOps.harness.suspensionSummaryWithAvg', {
                          clean: suspension.cleanSuspensions,
                          coldOpens: suspension.coldOpens,
                          avgMs: Math.round(
                            suspension.coldOpenTotalMs / suspension.coldOpens,
                          ),
                        })
                      : t('managedLocalOps.harness.suspensionSummary', {
                          clean: suspension.cleanSuspensions,
                          coldOpens: suspension.coldOpens,
                        })}
                  </span>
                </div>
              )}
              {suspensionAlerts.length > 0 && (
                <div
                  className={styles.warningNote}
                  data-managed-local-harness-suspension-alerts="true"
                >
                  {t('managedLocalOps.harness.suspensionAlerts')}:{' '}
                  {suspensionAlerts.join(', ')}
                </div>
              )}
              {status.harness.stale && (
                <div className={styles.errorBanner}>
                  {t('managedLocalOps.harness.stale')}
                </div>
              )}
              {status.harness.error && (
                <div className={styles.errorBanner}>{status.harness.error}</div>
              )}
            </div>

            <div className={styles.subcard}>
              <div className={styles.subcardTitle}>
                <span>{t('managedLocalOps.storage.title')}</span>
              </div>
              <div className={styles.row}>
                <span className={styles.rowLabel}>
                  {t('managedLocalOps.storage.totalSize')}
                </span>
                <span className={styles.rowValue}>
                  {formatBytes(status.storage.dataDirectoryBytes)}
                </span>
              </div>
              {status.storage.dataDirectoryBytesTruncated && (
                <div
                  className={styles.row}
                  data-managed-local-storage-partial="true"
                >
                  <span className={styles.rowValue}>
                    {t('managedLocalOps.storage.partial')}
                  </span>
                </div>
              )}
              {status.storage.databaseEngine === 'mysql' ? (
                <div className={styles.row}>
                  <span className={styles.rowLabel}>
                    {t('managedLocalOps.storage.databaseBackend')}
                  </span>
                  <span className={styles.rowValue}>
                    {status.storage.databaseTarget
                      ? `MySQL (${status.storage.databaseTarget})`
                      : 'MySQL'}
                  </span>
                </div>
              ) : (
                <div className={styles.row}>
                  <span className={styles.rowLabel}>
                    {t('managedLocalOps.storage.databaseSize')}
                  </span>
                  <span className={styles.rowValue}>
                    {formatBytes(status.storage.databaseBytes)}
                  </span>
                </div>
              )}
              <div className={styles.row}>
                <span className={styles.rowLabel}>
                  {t('managedLocalOps.storage.logsSize')}
                </span>
                <span className={styles.rowValue}>
                  {formatBytes(status.storage.logsBytes)}
                </span>
              </div>
              {typeof status.storage.workspacesBytes === 'number' && (
                <div className={styles.row}>
                  <span className={styles.rowLabel}>
                    {t('managedLocalOps.storage.workspacesSize')}
                  </span>
                  <span className={styles.rowValue}>
                    {formatBytes(status.storage.workspacesBytes)}
                  </span>
                </div>
              )}
              {status.storage.databaseEngine !== 'mysql' &&
                typeof status.storage.backupsBytes === 'number' && (
                  <div className={styles.row}>
                    <span className={styles.rowLabel}>
                      {t('managedLocalOps.storage.backupsSize')}
                    </span>
                    <span className={styles.rowValue}>
                      {formatBytes(status.storage.backupsBytes)}
                    </span>
                  </div>
                )}
              {typeof status.storage.runtimeBytes === 'number' && (
                <div className={styles.row}>
                  <span className={styles.rowLabel}>
                    {t('managedLocalOps.storage.runtimeSize')}
                  </span>
                  <span className={styles.rowValue}>
                    {formatBytes(status.storage.runtimeBytes)}
                  </span>
                </div>
              )}
              {backupMeta && status.storage.databaseEngine !== 'mysql' && (
                <div
                  className={styles.row}
                  data-managed-local-backup-meta="true"
                >
                  <span className={styles.rowLabel}>
                    {t('managedLocalOps.storage.lastBackup')}
                  </span>
                  <span className={styles.rowValue}>
                    {[
                      t('managedLocalOps.storage.backupSummary', {
                        count: backupMeta.backupCount,
                      }),
                      backupMeta.lastBackupReason ?? null,
                      backupMeta.lastBackupAt
                        ? new Date(backupMeta.lastBackupAt).toLocaleDateString()
                        : null,
                    ]
                      .filter(Boolean)
                      .join(' · ')}
                  </span>
                </div>
              )}
              <div className={styles.row}>
                <span className={styles.rowLabel}>
                  {t('managedLocalOps.storage.diskFree')}
                </span>
                <span className={styles.rowValue}>
                  {status.storage.diskFreeBytes !== null &&
                  status.storage.diskTotalBytes !== null
                    ? t('managedLocalOps.storage.diskUsage', {
                        free: formatBytes(status.storage.diskFreeBytes),
                        total: formatBytes(status.storage.diskTotalBytes),
                        percent: status.storage.diskUsedPercent ?? 0,
                      })
                    : t('managedLocalOps.none')}
                </span>
              </div>
              {status.dataDirectory && (
                <div className={styles.row}>
                  <span className={styles.rowLabel}>
                    {t('managedLocalOps.storage.dataDir')}
                  </span>
                  <span
                    className={styles.pathValue}
                    title={status.dataDirectory}
                  >
                    <bdi>{status.dataDirectory}</bdi>
                  </span>
                </div>
              )}
              {status.storage.error && (
                <div className={styles.errorBanner}>{status.storage.error}</div>
              )}
            </div>

            <div className={styles.subcard}>
              <div className={styles.subcardTitle}>
                <span>{t('managedLocalOps.workers.title')}</span>
              </div>
              <div className={styles.row}>
                <span className={styles.rowLabel}>
                  {t('managedLocalOps.takeover.phase')}
                </span>
                <span className={styles.rowValue}>
                  {liveTakeoverActive
                    ? t('managedLocalOps.takeover.settling', {
                        remaining: remainingSeconds,
                      })
                    : t('managedLocalOps.takeover.steady', {
                        seconds: Math.round(
                          status.takeover.writerLeaseDurationMs / 1_000,
                        ),
                      })}
                </span>
              </div>
              <div className={styles.row}>
                <span className={styles.rowLabel}>
                  {t('managedLocalOps.workers.summary')}
                </span>
                <span className={styles.rowValue}>
                  {t('managedLocalOps.workers.summaryCounts', {
                    alive: status.workers.alive,
                    total: status.workers.total,
                    ready: status.workers.ready,
                    stale: status.workers.stale,
                    retired: status.workers.retired,
                  })}
                </span>
              </div>
              {status.workers.totalRssBytes !== undefined && (
                <div className={styles.row}>
                  <span className={styles.rowLabel}>
                    {t('managedLocalOps.workers.rss')}
                  </span>
                  <span className={styles.rowValue}>
                    {t('managedLocalOps.workers.rssValue', {
                      rss: formatBytes(status.workers.totalRssBytes),
                      sampled:
                        status.workers.rssSampled ?? status.workers.alive,
                    })}
                  </span>
                </div>
              )}
              {status.workers.error ? (
                <div className={styles.errorBanner}>{status.workers.error}</div>
              ) : status.workers.items.length === 0 ? (
                <div className={styles.muted}>
                  {t('managedLocalOps.workers.none')}
                </div>
              ) : (
                <div className={styles.workerList}>
                  {status.workers.items.slice(0, 8).map((worker, index) => {
                    const recordFormatLabel =
                      worker.version === 2
                        ? t('managedLocalOps.workers.recordFormatCgroupV2')
                        : t('managedLocalOps.workers.recordFormatV1', {
                            version: worker.version,
                          });
                    const chipTitle = [
                      `PID ${worker.pid}`,
                      recordFormatLabel,
                      worker.startedAt ? `started ${worker.startedAt}` : null,
                      worker.sameBoot === false ? 'previous boot' : null,
                    ]
                      .filter(Boolean)
                      .join(' · ');
                    return (
                      <span
                        key={`${worker.id}-${worker.pid}-${worker.state}-${index}`}
                        className={styles.workerChip}
                        title={chipTitle}
                      >
                        <span>{worker.id}</span>
                        <span>{worker.state}</span>
                        {worker.rssBytes !== undefined && (
                          <span>{formatBytes(worker.rssBytes)}</span>
                        )}
                        <span
                          className={`${styles.badge} ${
                            worker.alive ? styles.badgeOk : styles.badgeNeutral
                          }`}
                        >
                          {worker.alive
                            ? t('managedLocalOps.workers.aliveTag')
                            : t('managedLocalOps.workers.staleTag')}
                        </span>
                      </span>
                    );
                  })}
                </div>
              )}
              {(status.workers.truncated || status.workers.itemsTruncated) && (
                <div
                  className={styles.muted}
                  data-managed-local-workers-truncated="true"
                >
                  {status.workers.truncated
                    ? t('managedLocalOps.workers.truncated')
                    : t('managedLocalOps.workers.itemsTruncated')}
                </div>
              )}
            </div>

            {hasWorkloadSection && controlPlane && (
              <div
                className={styles.subcard}
                data-managed-local-workload="true"
              >
                <div className={styles.subcardTitle}>
                  <span>{t('managedLocalOps.workload.title')}</span>
                </div>
                {controlPlane.sessions && (
                  <div className={styles.row}>
                    <span className={styles.rowLabel}>
                      {t('managedLocalOps.workload.sessions')}
                    </span>
                    <span className={styles.rowValue}>
                      {t('managedLocalOps.workload.sessionsValue', {
                        active: controlPlane.sessions.active,
                        placed: controlPlane.sessions.harnessPlaced,
                      })}
                    </span>
                  </div>
                )}
                {controlPlane.turns && (
                  <div className={styles.row}>
                    <span className={styles.rowLabel}>
                      {t('managedLocalOps.workload.turns')}
                    </span>
                    <span className={styles.rowValue}>
                      {t('managedLocalOps.workload.turnsValue', {
                        active: controlPlane.turns.active,
                        parked: controlPlane.turns.actionParked,
                      })}
                    </span>
                  </div>
                )}
                {controlPlane.pendingActions !== undefined && (
                  <div className={styles.row}>
                    <span className={styles.rowLabel}>
                      {t('managedLocalOps.workload.pendingActions')}
                    </span>
                    <span className={styles.rowValue}>
                      {controlPlane.pendingActions}
                    </span>
                  </div>
                )}
                {controlPlane.claimBacklog && (
                  <div className={styles.row}>
                    <span className={styles.rowLabel}>
                      {t('managedLocalOps.workload.claimQueue')}
                    </span>
                    <span className={styles.rowValue}>
                      {controlPlane.claimBacklog.count > 0
                        ? t('managedLocalOps.workload.claimQueueWaiting', {
                            count: controlPlane.claimBacklog.count,
                            seconds: Math.round(
                              controlPlane.claimBacklog.oldestAgeMs / 1_000,
                            ),
                          })
                        : t('managedLocalOps.workload.claimQueueEmpty')}
                    </span>
                  </div>
                )}
                {hasRecoveryAlerts && (
                  <div
                    className={styles.warningNote}
                    data-managed-local-recovery-alerts="true"
                  >
                    {t('managedLocalOps.workload.recoveryBlocked', {
                      turns: blockedTurns,
                      heads: blockedHeads,
                    })}
                  </div>
                )}
                {hasStaleClaimBacklog && controlPlane.claimBacklog && (
                  <div
                    className={styles.warningNote}
                    data-managed-local-claim-backlog-alert="true"
                  >
                    {t('managedLocalOps.workload.claimBacklogAlert', {
                      count: controlPlane.claimBacklog.count,
                      seconds: Math.max(
                        1,
                        Math.round(
                          controlPlane.claimBacklog.oldestAgeMs / 1_000,
                        ),
                      ),
                    })}
                  </div>
                )}
                {controlPlane.workloadUnavailable && (
                  <div
                    className={styles.warningNote}
                    data-managed-local-workload-unavailable="true"
                  >
                    {t('managedLocalOps.workload.unavailable')}
                  </div>
                )}
              </div>
            )}

            {runtimeCfg && (
              <div
                className={styles.subcard}
                data-managed-local-runtime-config="true"
              >
                <div className={styles.subcardTitle}>
                  <span>{t('managedLocalOps.runtime.title')}</span>
                </div>
                {runtimeCfg.totalManagedRssBytes !== undefined && (
                  <div className={styles.row}>
                    <span className={styles.rowLabel}>
                      {t('managedLocalOps.runtime.totalRss')}
                    </span>
                    <span className={styles.rowValue}>
                      {formatBytes(runtimeCfg.totalManagedRssBytes)}
                    </span>
                  </div>
                )}
                {runtimeCfg.approvalMode && (
                  <div className={styles.row}>
                    <span className={styles.rowLabel}>
                      {t('managedLocalOps.runtime.approvalMode')}
                    </span>
                    <span className={styles.rowValue}>
                      {runtimeCfg.approvalMode}
                    </span>
                  </div>
                )}
                {runtimeCfg.modelCount !== undefined && (
                  <div className={styles.row}>
                    <span className={styles.rowLabel}>
                      {t('managedLocalOps.runtime.models')}
                    </span>
                    <span className={styles.rowValue}>
                      {runtimeCfg.defaultModelId
                        ? t('managedLocalOps.runtime.modelsWithDefault', {
                            count: runtimeCfg.modelCount,
                            defaultModel: runtimeCfg.defaultModelId,
                          })
                        : t('managedLocalOps.runtime.modelsValue', {
                            count: runtimeCfg.modelCount,
                          })}
                    </span>
                  </div>
                )}
                {runtimeCfg.javaVersion && (
                  <div className={styles.row}>
                    <span className={styles.rowLabel}>
                      {t('managedLocalOps.runtime.javaRuntime')}
                    </span>
                    <span className={styles.rowValue}>
                      {runtimeCfg.javaSource
                        ? `${runtimeCfg.javaVersion} (${t(`managedLocalOps.runtime.javaSource.${runtimeCfg.javaSource}`)})`
                        : runtimeCfg.javaVersion}
                    </span>
                  </div>
                )}
                {(() => {
                  const serverBuild = [
                    formatWorkerVersionLabel(runtimeCfg.cliVersion) ?? null,
                    runtimeCfg.serverSha256Prefix ?? null,
                  ]
                    .filter(Boolean)
                    .join(' · ');
                  return serverBuild ? (
                    <div className={styles.row}>
                      <span className={styles.rowLabel}>
                        {t('managedLocalOps.runtime.serverBuild')}
                      </span>
                      <span className={styles.rowValue}>{serverBuild}</span>
                    </div>
                  ) : null;
                })()}
                {(runtimeCfg.mcpManifestActive !== undefined ||
                  runtimeCfg.hookManifestActive !== undefined) && (
                  <div className={styles.row}>
                    <span className={styles.rowLabel}>
                      {t('managedLocalOps.runtime.bridges')}
                    </span>
                    <span className={styles.rowValue}>
                      {[
                        runtimeCfg.mcpManifestActive !== undefined
                          ? `MCP ${t(runtimeCfg.mcpManifestActive ? 'managedLocalOps.runtime.bridgeOn' : 'managedLocalOps.runtime.bridgeOff')}`
                          : null,
                        runtimeCfg.hookManifestActive !== undefined
                          ? `Hooks ${t(runtimeCfg.hookManifestActive ? 'managedLocalOps.runtime.bridgeOn' : 'managedLocalOps.runtime.bridgeOff')}`
                          : null,
                      ]
                        .filter(Boolean)
                        .join(' · ')}
                    </span>
                  </div>
                )}
              </div>
            )}
          </div>

          <div className={styles.logsSection}>
            <div className={styles.logsHeader}>
              <span className={styles.subcardTitle}>
                {t('managedLocalOps.logs.title')}
              </span>
              <div className={styles.logsControls}>
                {(['server', 'harness'] as const).map((source) => {
                  const meta = status.logs.sources.find(
                    (entry) => entry.source === source,
                  );
                  const active = logSource === source;
                  return (
                    <button
                      key={source}
                      type="button"
                      aria-pressed={active}
                      className={`${styles.button} ${active ? styles.buttonActive : ''}`}
                      data-managed-local-log-source={source}
                      onClick={() => {
                        setLogSource(source);
                        if (logsOpen) {
                          void loadLogs(source);
                        }
                      }}
                    >
                      {t(`managedLocalOps.logs.source.${source}`)}
                      {meta?.available && meta.sizeBytes !== null
                        ? ` (${formatBytes(meta.sizeBytes)})`
                        : !meta?.available
                          ? ` (${t('managedLocalOps.logs.unavailable')})`
                          : ''}
                    </button>
                  );
                })}
                <button
                  type="button"
                  className={styles.button}
                  data-managed-local-log-fetch="true"
                  disabled={logsLoading}
                  onClick={() => {
                    setLogsOpen(true);
                    void loadLogs(logSource);
                  }}
                >
                  {logsOpen
                    ? t('managedLocalOps.logs.reload')
                    : t('managedLocalOps.logs.load')}
                </button>
                {logsOpen && (
                  <>
                    <button
                      type="button"
                      className={styles.button}
                      data-managed-local-log-copy="true"
                      disabled={!logPayload || logPayload.lines.length === 0}
                      onClick={() => {
                        if (!logPayload) return;
                        void writeClipboardText(
                          logPayload.lines.join('\n'),
                        ).then(flashLogsCopied, warnClipboardWriteFailure);
                      }}
                    >
                      {logsCopied
                        ? t('managedLocalOps.logs.copied')
                        : t('managedLocalOps.logs.copy')}
                    </button>
                    <button
                      type="button"
                      className={styles.button}
                      data-managed-local-log-hide="true"
                      onClick={() => setLogsOpen(false)}
                    >
                      {t('managedLocalOps.logs.hide')}
                    </button>
                  </>
                )}
              </div>
            </div>

            {logsOpen && (
              <>
                {logsLoading && (
                  <div className={styles.muted}>
                    {t('managedLocalOps.logs.loading')}
                  </div>
                )}
                {logsError && (
                  <div className={styles.errorBanner} role="alert">
                    {t('managedLocalOps.logs.loadFailed')}: {logsError}
                  </div>
                )}
                {logPayload && !logsLoading && (
                  <>
                    <div className={styles.logsMeta}>
                      <span>
                        {t('managedLocalOps.logs.meta', {
                          lines: logPayload.lines.length,
                          size: formatBytes(logPayload.sizeBytes),
                        })}
                      </span>
                      {(logPayload.truncatedByBytes ||
                        logPayload.truncatedByLines) && (
                        <span>{t('managedLocalOps.logs.truncated')}</span>
                      )}
                      {logPayload.redactedLines > 0 && (
                        <span
                          className={`${styles.badge} ${styles.badgeDegraded}`}
                          data-managed-local-log-redacted={
                            logPayload.redactedLines
                          }
                        >
                          {t('managedLocalOps.logs.redacted', {
                            count: logPayload.redactedLines,
                          })}
                        </span>
                      )}
                    </div>
                    {logPayload.lines.length === 0 ? (
                      <div className={styles.muted}>
                        {t('managedLocalOps.logs.empty')}
                      </div>
                    ) : (
                      <pre
                        dir="ltr"
                        className={styles.logPre}
                        data-managed-local-log-output="true"
                      >
                        {logPayload.lines.join('\n')}
                      </pre>
                    )}
                  </>
                )}
              </>
            )}
          </div>
        </>
      )}
      {fleet}
    </section>
  );
}
