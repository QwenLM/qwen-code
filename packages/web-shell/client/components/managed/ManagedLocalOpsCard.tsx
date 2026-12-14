/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useWorkspace } from '@qwen-code/web-shell/daemon-react-sdk';
import type { DaemonClient } from '@qwen-code/sdk/daemon';
import { getDaemonToken } from '../../config/daemon';
import { createDaemonRestRequest } from '../../daemon/rest-request.js';
import { useCopiedFlash } from '../../hooks/useCopiedFlash';
import { useI18n } from '../../i18n';
import {
  warnClipboardWriteFailure,
  writeClipboardText,
} from '../../utils/clipboard';
import styles from './ManagedLocalOpsCard.module.css';

export type ManagedLocalLogSource = 'server' | 'harness';

export interface ManagedLocalOpsStatus {
  schemaVersion: 1;
  generatedAt: string;
  overallStatus: 'ok' | 'degraded' | 'error';
  dataDirectory: string | null;
  java: {
    status: 'up' | 'down' | 'degraded' | 'unreachable';
    ready: boolean;
    httpStatus: number | null;
    pid: number | null;
    pidAlive: boolean | null;
    actuatorStatus: string | null;
    components: Record<string, string>;
    checkedAt: string;
    latencyMs: number;
    error?: string;
  };
  harness: {
    status: 'ok' | 'draining' | 'degraded' | 'unavailable';
    state: string | null;
    pollStatus: string | null;
    pid: number | null;
    pidAlive: boolean | null;
    instanceId: string | null;
    startedAt: string | null;
    lastPollAt: string | null;
    updatedAt: string | null;
    stale: boolean;
    error?: string;
  };
  storage: {
    status: 'ok' | 'unavailable';
    dataDirectoryBytes: number | null;
    databaseBytes: number | null;
    logsBytes: number | null;
    diskFreeBytes: number | null;
    diskTotalBytes: number | null;
    diskUsedPercent: number | null;
    error?: string;
  };
  workers: {
    status: 'ok' | 'unavailable';
    total: number;
    alive: number;
    ready: number;
    retiring: number;
    retired: number;
    stale: number;
    items: Array<{
      id: string;
      state: string;
      pid: number;
      alive: boolean;
      sameBoot: boolean | null;
      version: number;
    }>;
    error?: string;
  };
  takeover: {
    startedAt: string | null;
    uptimeMs: number | null;
    writerLeaseDurationMs: number;
    leaseTakeoverRemainingMs: number;
    leaseTakeoverActive: boolean;
    phase: 'settling' | 'steady';
    adoptableWorkers: number;
  };
  logs: {
    sources: Array<{
      source: ManagedLocalLogSource;
      available: boolean;
      sizeBytes: number | null;
      updatedAt: string | null;
    }>;
  };
}

export interface ManagedLocalOpsLogsPayload {
  schemaVersion: 1;
  source: ManagedLocalLogSource;
  tailLines: number;
  maxTailLines: number;
  maxBytes: number;
  sizeBytes: number;
  truncatedByBytes: boolean;
  truncatedByLines: boolean;
  redactedLines: number;
  updatedAt: string;
  lines: string[];
}

export interface ManagedLocalOpsCardProps {
  request?: (path: string, init?: RequestInit) => Promise<Response>;
  refreshKey?: number;
}

const DEFAULT_TAIL_LINES = 200;

function formatBytes(bytes: number | null): string {
  if (bytes === null || !Number.isFinite(bytes) || bytes < 0) return '—';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  if (bytes < 1024 * 1024 * 1024)
    return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GiB`;
}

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
}: ManagedLocalOpsCardProps) {
  const { t } = useI18n();
  const workspace = useWorkspace();
  const daemonClient = (workspace as { client?: DaemonClient }).client;
  const requester = useMemo(
    () =>
      injectedRequest ??
      createDaemonRestRequest(
        workspace.baseUrl,
        workspace.token || getDaemonToken(),
        daemonClient,
      ),
    [injectedRequest, workspace.baseUrl, workspace.token, daemonClient],
  );

  const [status, setStatus] = useState<ManagedLocalOpsStatus | null>(null);
  const [statusLoadedAt, setStatusLoadedAt] = useState<number>(0);
  const [unavailable, setUnavailable] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [nowTick, setNowTick] = useState(() => Date.now());
  const [logsOpen, setLogsOpen] = useState(false);
  const [logSource, setLogSource] = useState<ManagedLocalLogSource>('server');
  const [logPayload, setLogPayload] =
    useState<ManagedLocalOpsLogsPayload | null>(null);
  const [logsLoading, setLogsLoading] = useState(false);
  const [logsError, setLogsError] = useState<string | null>(null);
  const [logsCopied, flashLogsCopied] = useCopiedFlash();

  const statusAbortRef = useRef<AbortController | null>(null);
  const logsAbortRef = useRef<AbortController | null>(null);

  const loadStatus = useCallback(async () => {
    statusAbortRef.current?.abort();
    const controller = new AbortController();
    statusAbortRef.current = controller;
    setLoading(true);
    setError(null);
    try {
      const response = await requester('/managed/local/ops/status', {
        signal: controller.signal,
      });
      if (controller.signal.aborted) return;
      if (response.status === 404) {
        setUnavailable(true);
        setStatus(null);
        return;
      }
      if (!response.ok) {
        throw new Error(`HTTP ${response.status}`);
      }
      const data = (await response.json()) as ManagedLocalOpsStatus;
      if (controller.signal.aborted) return;
      setUnavailable(false);
      setStatus(data);
      const now = Date.now();
      setStatusLoadedAt(now);
      setNowTick(now);
    } catch (err) {
      if (controller.signal.aborted) return;
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      if (!controller.signal.aborted) {
        setLoading(false);
      }
    }
  }, [requester]);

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
    void loadStatus();
    return () => {
      statusAbortRef.current?.abort();
    };
  }, [loadStatus, refreshKey]);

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

  useEffect(() => {
    if (!liveTakeoverActive) return undefined;
    const timer = window.setInterval(() => {
      setNowTick(Date.now());
    }, 1_000);
    return () => window.clearInterval(timer);
  }, [liveTakeoverActive]);

  if (unavailable) return null;

  const formatProcess = (pid: number | null, alive: boolean | null) => {
    if (pid === null) return t('managedLocalOps.none');
    if (alive === true) return t('managedLocalOps.processAlive', { pid });
    if (alive === false) return t('managedLocalOps.processExited', { pid });
    return t('managedLocalOps.processUnknown', { pid });
  };

  const remainingSeconds = Math.ceil(liveTakeoverRemainingMs / 1_000);
  const componentEntries = status ? Object.entries(status.java.components) : [];

  return (
    <section
      className={styles.panel}
      data-managed-local-ops="true"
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
          </div>
          <p className={styles.subtitle}>{t('managedLocalOps.subtitle')}</p>
        </div>
        <button
          type="button"
          className={styles.button}
          data-managed-local-ops-refresh="true"
          disabled={loading}
          onClick={() => void loadStatus()}
        >
          {loading
            ? t('managedLocalOps.refreshing')
            : t('managedLocalOps.refresh')}
        </button>
      </div>

      {error && (
        <div className={styles.errorBanner} role="alert">
          {t('managedLocalOps.loadFailed')}: {error}
        </div>
      )}

      {!status && loading && !error && (
        <div className={styles.muted}>{t('managedLocalOps.loading')}</div>
      )}

      {status && (
        <>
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
                  {formatProcess(status.java.pid, status.java.pidAlive)}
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
                  {formatProcess(status.harness.pid, status.harness.pidAlive)}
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
              <div className={styles.row}>
                <span className={styles.rowLabel}>
                  {t('managedLocalOps.storage.databaseSize')}
                </span>
                <span className={styles.rowValue}>
                  {formatBytes(status.storage.databaseBytes)}
                </span>
              </div>
              <div className={styles.row}>
                <span className={styles.rowLabel}>
                  {t('managedLocalOps.storage.logsSize')}
                </span>
                <span className={styles.rowValue}>
                  {formatBytes(status.storage.logsBytes)}
                </span>
              </div>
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
              {status.workers.error ? (
                <div className={styles.errorBanner}>{status.workers.error}</div>
              ) : status.workers.items.length === 0 ? (
                <div className={styles.muted}>
                  {t('managedLocalOps.workers.none')}
                </div>
              ) : (
                <div className={styles.workerList}>
                  {status.workers.items.slice(0, 8).map((worker, index) => (
                    <span
                      key={`${worker.id}-${worker.pid}-${worker.state}-${index}`}
                      className={styles.workerChip}
                    >
                      <span>{worker.id}</span>
                      <span>{worker.state}</span>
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
                  ))}
                </div>
              )}
            </div>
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
    </section>
  );
}
