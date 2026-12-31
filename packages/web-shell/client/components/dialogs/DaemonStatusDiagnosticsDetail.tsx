/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { ReactNode } from 'react';
import type {
  DaemonStatusReport,
  DaemonStatusReportSection,
  DaemonStatusReportSession,
} from '@qwen-code/web-shell/daemon-react-sdk';
import { useI18n } from '../../i18n';
import {
  extractProblemCells,
  formatBytes,
  formatCount,
  formatDurationMs,
  formatRelativeAge,
  resolveRelativeAnchorMs,
} from './daemon-status-format';
import { Card, Row, levelClass } from './daemon-status-ui';
import { DaemonStatusAcpDiagnosticsCard } from './DaemonStatusAcpDiagnostics';
import { DiagnosticsSessionControls } from './daemon-ops/DiagnosticsSessionControls';
import type { DiagnosticsSessionFilter } from './daemon-ops/daemon-ops-model';
import styles from './DaemonStatusDialog.module.css';

function preheatBadgeClass(status: string): string {
  if (status === 'succeeded') return styles.levelOk;
  if (status === 'failed') return styles.levelError;
  if (status === 'running' || status === 'scheduled') {
    return styles.levelWarning;
  }
  return styles.levelUnavailable;
}

function WorkspaceSectionRow({
  name,
  section,
}: {
  name: string;
  section: DaemonStatusReportSection;
}) {
  const { t } = useI18n();
  const summaryEntries = Object.entries(section.summary ?? {});
  const problemCells = extractProblemCells(section.data);
  return (
    <div className={styles.workspaceRow}>
      <div className={styles.workspaceRowHead}>
        <span className={`${styles.badge} ${levelClass(section.status)}`}>
          {t(`daemon.level.${section.status}`)}
        </span>
        <span className={styles.workspaceName}>{name}</span>
        <span className={styles.workspaceDuration}>
          {formatDurationMs(section.durationMs)}
        </span>
      </div>
      {section.error && (
        <div className={styles.workspaceError}>{section.error.message}</div>
      )}
      {problemCells.map((cell, index) => (
        <div key={`${cell.label}-${index}`} className={styles.workspaceCell}>
          <span className={`${styles.badge} ${levelClass(cell.status)}`}>
            {t(`daemon.level.${cell.status}`)}
          </span>
          <span className={styles.workspaceCellLabel}>{cell.label}</span>
          {cell.message && (
            <span className={styles.workspaceCellMessage}>{cell.message}</span>
          )}
        </div>
      ))}
      {summaryEntries.length > 0 && (
        <div className={styles.workspaceSummary}>
          {summaryEntries.map(([key, value]) => (
            <span key={key} className={styles.summaryChip}>
              {key}: {value === null ? t('common.na') : String(value)}
            </span>
          ))}
        </div>
      )}
    </div>
  );
}

// Exported so the Diagnostics tab can render it from the summary payload when
// the detail=full fetch failed: `logHealth`/`logMode` are summary fields, and a
// degraded daemon is exactly when the full fetch times out.
export function LogsAndStartupCard({
  daemon,
  detailDaemon,
}: {
  daemon: DaemonStatusReport['daemon'];
  detailDaemon?: DaemonStatusReport['daemon'];
}) {
  const { t } = useI18n();
  // Live log health/mode and startup timings come from the freshness-arbitrated
  // report; full-only log location/drop/issue details come from the detail
  // report so cached detail can never shadow a newer degraded summary.
  const logPath = detailDaemon?.logPath;
  const logIssues = detailDaemon?.logIssues;
  const logDroppedRecords = detailDaemon?.logDroppedRecords;
  const logDroppedBytes = detailDaemon?.logDroppedBytes;
  const hasLogs =
    daemon.logHealth !== undefined ||
    daemon.logMode !== undefined ||
    logPath !== undefined ||
    (logIssues?.length ?? 0) > 0 ||
    logDroppedRecords !== undefined ||
    logDroppedBytes !== undefined;
  const startup = daemon.startup;
  const hasStartup = Boolean(
    startup &&
      (startup.processToListenMs !== undefined ||
        startup.runQwenServeToListenMs !== undefined ||
        startup.preheat),
  );

  if (!hasLogs && !hasStartup) return null;

  const title =
    hasLogs && hasStartup
      ? t('daemon.full.logsAndStartup.title')
      : hasLogs
        ? t('daemon.full.logs.title')
        : t('daemon.full.startup.title');

  const droppedRecords = logDroppedRecords ?? 0;
  const droppedBytes = logDroppedBytes ?? 0;
  const hasDropped = droppedRecords > 0 || droppedBytes > 0;

  return (
    <Card title={title}>
      {daemon.logHealth !== undefined && (
        <Row
          label={t('daemon.full.logs.health')}
          value={
            <span
              className={`${styles.badge} ${
                daemon.logHealth === 'ok' ? styles.levelOk : styles.levelWarning
              }`}
            >
              {daemon.logHealth === 'ok'
                ? t('daemon.level.ok')
                : t('daemon.full.logs.degraded')}
            </span>
          }
        />
      )}
      {daemon.logMode !== undefined && (
        <Row
          label={t('daemon.full.logs.mode')}
          value={<bdi dir="ltr">{daemon.logMode}</bdi>}
        />
      )}
      {logPath !== undefined && (
        <div className={styles.pathRow}>
          <span className={styles.rowLabel}>{t('daemon.full.logs.path')}</span>
          <span className={styles.pathValue} title={logPath}>
            <bdi>{logPath}</bdi>
          </span>
        </div>
      )}
      {(logDroppedRecords !== undefined || logDroppedBytes !== undefined) && (
        <Row
          label={t('daemon.full.logs.dropped')}
          value={`${formatCount(droppedRecords)} / ${formatBytes(droppedBytes)}`}
          valueClassName={
            hasDropped
              ? `${styles.rowValue} ${styles.warningValue}`
              : styles.rowValue
          }
        />
      )}
      {logIssues && logIssues.length > 0 && (
        <Row
          label={t('daemon.full.logs.issues')}
          value={
            <span className={styles.chipRowEnd}>
              {logIssues.map((issue) => (
                <span
                  key={issue}
                  className={`${styles.badge} ${styles.levelWarning}`}
                >
                  <bdi dir="ltr">{issue}</bdi>
                </span>
              ))}
            </span>
          }
        />
      )}
      {startup && (
        <>
          {startup.processToListenMs !== undefined && (
            <Row
              label={t('daemon.full.startup.processToListen')}
              value={formatDurationMs(startup.processToListenMs)}
            />
          )}
          {startup.runQwenServeToListenMs !== undefined && (
            <Row
              label={t('daemon.full.startup.serveToListen')}
              value={formatDurationMs(startup.runQwenServeToListenMs)}
            />
          )}
          {startup.preheat && (
            <>
              <Row
                label={t('daemon.full.startup.preheat')}
                value={
                  <span className={styles.inlineValueGroup}>
                    <span
                      className={`${styles.badge} ${preheatBadgeClass(startup.preheat.status)}`}
                    >
                      <bdi dir="ltr">{startup.preheat.status}</bdi>
                    </span>
                    {startup.preheat.durationMs !== undefined && (
                      <span className={styles.mutedMeta}>
                        ({formatDurationMs(startup.preheat.durationMs)})
                      </span>
                    )}
                  </span>
                }
              />
              {startup.preheat.error && (
                <div className={styles.workspaceError}>
                  {startup.preheat.error}
                </div>
              )}
            </>
          )}
        </>
      )}
    </Card>
  );
}

export function DaemonStatusDiagnosticsDetail({
  report,
  workspaceSwitch,
  currentSessionId,
  onOpenSession,
  onCancelSession,
  onReleaseSession,
  requestedSessionFilter,
}: {
  report: DaemonStatusReport;
  workspaceSwitch?: ReactNode;
  currentSessionId?: string;
  onOpenSession?: (sessionId: string, workspaceCwd?: string) => void;
  onCancelSession?: (session: DaemonStatusReportSession) => Promise<void>;
  onReleaseSession?: (session: DaemonStatusReportSession) => Promise<void>;
  requestedSessionFilter?: {
    filter: DiagnosticsSessionFilter;
    key: number;
  };
}) {
  const { t } = useI18n();
  const full = report.full;
  if (!full) return null;

  const formatLastSeen = (
    lastSeenAt: number,
  ): { label: string; title: string } => {
    const localTitle = new Date(lastSeenAt).toLocaleString();
    const anchor = resolveRelativeAnchorMs(lastSeenAt, report.generatedAt);
    const age = formatRelativeAge(lastSeenAt, anchor);
    if (!age) {
      return {
        label: new Date(lastSeenAt).toLocaleTimeString(),
        title: localTitle,
      };
    }
    switch (age.kind) {
      case 'justNow':
        return { label: t('daemon.relative.justNow'), title: localTitle };
      case 'seconds':
        return {
          label: t('daemon.relative.secondsAgo', { value: age.value ?? 0 }),
          title: localTitle,
        };
      case 'minutes':
        return {
          label: t('daemon.relative.minutesAgo', { value: age.value ?? 0 }),
          title: localTitle,
        };
      case 'hours':
        return {
          label: t('daemon.relative.hoursAgo', { value: age.value ?? 0 }),
          title: localTitle,
        };
      case 'days':
        return {
          label: t('daemon.relative.daysAgo', { value: age.value ?? 0 }),
          title: localTitle,
        };
    }
  };

  const workspaceEntries = Object.entries(full.workspace).sort(([a], [b]) =>
    a.localeCompare(b),
  );
  return (
    <>
      <Card title={t('daemon.full.sessions.title')} dataSection="sessions">
        <DiagnosticsSessionControls
          sessions={full.sessions}
          currentSessionId={currentSessionId}
          formatBytes={formatBytes}
          formatLastSeen={formatLastSeen}
          onOpenSession={onOpenSession}
          onCancelSession={onCancelSession}
          onReleaseSession={onReleaseSession}
          requestedFilter={requestedSessionFilter}
        />
      </Card>

      {full.processOwnership && (
        <Card title={t('daemon.process.title')}>
          <p className={styles.mutedMeta}>{t('daemon.process.scope')}</p>
          {!full.processOwnership.length && (
            <p className={styles.empty}>{t('daemon.process.empty')}</p>
          )}
          {full.processOwnership.map((worker) => (
            <div
              key={worker.pid}
              className="min-w-0 [overflow-wrap:anywhere] tabular-nums py-2"
            >
              <div>
                <bdi>{worker.workspaceCwd}</bdi> ·{' '}
                {new Date(worker.sampledAt).toLocaleString()}
              </div>
              <strong>
                ACP · PID {worker.pid} · RSS{' '}
                {worker.rssBytes === undefined
                  ? '—'
                  : formatBytes(worker.rssBytes)}
              </strong>
              <div>
                {t('daemon.full.sessions.title')}:{' '}
                <bdi>{worker.sessionIds.join(', ') || '—'}</bdi>
              </div>
              <div>
                {t('daemon.process.shell')}: {worker.shellRoots?.length ?? '—'}
              </div>
              {worker.shellRoots?.map((root) => (
                <div key={root.pid} className="ps-3 py-1">
                  <bdi>{root.sessionId}</bdi> → {t('daemon.process.agent')}{' '}
                  <bdi>{root.agentId ?? t('daemon.process.main')}</bdi> →
                  run_shell_command <bdi>{root.callId ?? '—'}</bdi> · PID{' '}
                  {root.pid} · RSS{' '}
                  {root.rssBytes === undefined
                    ? '—'
                    : formatBytes(root.rssBytes)}
                </div>
              ))}
            </div>
          ))}
        </Card>
      )}
      <Card title={t('daemon.full.workspace.title')} dataSection="workspace">
        {workspaceSwitch}
        {workspaceEntries.length === 0 ? (
          <div className={styles.empty}>{t('daemon.full.workspace.empty')}</div>
        ) : (
          workspaceEntries.map(([name, section]) => (
            <WorkspaceSectionRow key={name} name={name} section={section} />
          ))
        )}
      </Card>

      <DaemonStatusAcpDiagnosticsCard report={report} />

      <Card title={t('daemon.full.auth.title')}>
        <Row
          label={t('daemon.full.auth.providers')}
          value={
            full.auth.supportedDeviceFlowProviders.join(', ') ||
            t('daemon.none')
          }
        />
        <Row
          label={t('daemon.full.auth.pending')}
          value={full.auth.pendingDeviceFlowCount}
        />
        <Row
          label={t('daemon.full.acp.title')}
          value={full.acpConnections.length}
        />
      </Card>
    </>
  );
}
