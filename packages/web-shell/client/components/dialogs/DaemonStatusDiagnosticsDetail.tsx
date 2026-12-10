/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { ReactNode } from 'react';
import type {
  DaemonStatusReport,
  DaemonStatusReportLevel,
  DaemonStatusReportSection,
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
import styles from './DaemonStatusDialog.module.css';

function DiagnosticsCard({
  title,
  children,
}: {
  title: string;
  children: ReactNode;
}) {
  return (
    <section className={styles.card}>
      <h3 className={styles.cardTitle}>{title}</h3>
      {children}
    </section>
  );
}

function DiagnosticsRow({
  label,
  value,
  valueClassName,
}: {
  label: string;
  value: ReactNode;
  valueClassName?: string;
}) {
  return (
    <div className={styles.row}>
      <span className={styles.rowLabel}>{label}</span>
      <span className={valueClassName ?? styles.rowValue}>{value}</span>
    </div>
  );
}

function levelClass(
  level: DaemonStatusReportLevel | 'unavailable',
): string | undefined {
  switch (level) {
    case 'ok':
      return styles.levelOk;
    case 'warning':
      return styles.levelWarning;
    case 'error':
      return styles.levelError;
    default:
      return styles.levelUnavailable;
  }
}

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

function LogsAndStartupCard({
  daemon,
}: {
  daemon: DaemonStatusReport['daemon'];
}) {
  const { t } = useI18n();
  const hasLogs =
    daemon.logHealth !== undefined ||
    daemon.logMode !== undefined ||
    daemon.logPath !== undefined ||
    (daemon.logIssues?.length ?? 0) > 0 ||
    daemon.logDroppedRecords !== undefined ||
    daemon.logDroppedBytes !== undefined;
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

  const droppedRecords = daemon.logDroppedRecords ?? 0;
  const droppedBytes = daemon.logDroppedBytes ?? 0;
  const hasDropped = droppedRecords > 0 || droppedBytes > 0;

  return (
    <DiagnosticsCard title={title}>
      {daemon.logHealth !== undefined && (
        <DiagnosticsRow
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
        <DiagnosticsRow
          label={t('daemon.full.logs.mode')}
          value={<bdi dir="ltr">{daemon.logMode}</bdi>}
        />
      )}
      {daemon.logPath !== undefined && (
        <div className={styles.pathRow}>
          <span className={styles.rowLabel}>{t('daemon.full.logs.path')}</span>
          <span className={styles.pathValue} title={daemon.logPath}>
            <bdi>{daemon.logPath}</bdi>
          </span>
        </div>
      )}
      {(daemon.logDroppedRecords !== undefined ||
        daemon.logDroppedBytes !== undefined) && (
        <DiagnosticsRow
          label={t('daemon.full.logs.dropped')}
          value={`${formatCount(droppedRecords)} / ${formatBytes(droppedBytes)}`}
          valueClassName={
            hasDropped
              ? `${styles.rowValue} ${styles.warningValue}`
              : styles.rowValue
          }
        />
      )}
      {daemon.logIssues && daemon.logIssues.length > 0 && (
        <DiagnosticsRow
          label={t('daemon.full.logs.issues')}
          value={
            <span className={styles.chipRowEnd}>
              {daemon.logIssues.map((issue) => (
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
            <DiagnosticsRow
              label={t('daemon.full.startup.processToListen')}
              value={formatDurationMs(startup.processToListenMs)}
            />
          )}
          {startup.runQwenServeToListenMs !== undefined && (
            <DiagnosticsRow
              label={t('daemon.full.startup.serveToListen')}
              value={formatDurationMs(startup.runQwenServeToListenMs)}
            />
          )}
          {startup.preheat && (
            <>
              <DiagnosticsRow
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
    </DiagnosticsCard>
  );
}

export function DaemonStatusDiagnosticsDetail({
  report,
}: {
  report: DaemonStatusReport;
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
    <div className={styles.diagnosticsPanel}>
      <LogsAndStartupCard daemon={report.daemon} />

      <DiagnosticsCard title={t('daemon.full.sessions.title')}>
        {full.sessions.length === 0 ? (
          <div className={styles.empty}>{t('daemon.full.sessions.empty')}</div>
        ) : (
          full.sessions.map((session) => {
            const lastSeen =
              typeof session.lastSeenAt === 'number' &&
              Number.isFinite(session.lastSeenAt)
                ? formatLastSeen(session.lastSeenAt)
                : null;
            const evicted = session.eventRingEvictedEvents ?? 0;
            const hasDiagnosticMeta = Boolean(
              session.currentModelId ||
                session.currentApprovalMode ||
                typeof session.eventRingBytes === 'number' ||
                evicted > 0 ||
                typeof session.maxJournalBytes === 'number',
            );

            return (
              <div key={session.sessionId} className={styles.sessionRow}>
                <div className={styles.sessionHead}>
                  <div className={styles.sessionName}>
                    {session.displayName || session.sessionId}
                  </div>
                  {lastSeen && (
                    <span
                      className={styles.sessionLastSeen}
                      title={lastSeen.title}
                    >
                      {`${t('daemon.full.session.lastSeen')}: ${lastSeen.label}`}
                    </span>
                  )}
                </div>
                {session.workspaceCwd && (
                  <div className={styles.itemPath} title={session.workspaceCwd}>
                    <bdi>{session.workspaceCwd}</bdi>
                  </div>
                )}
                <div className={styles.sessionMeta}>
                  <span>
                    {t('common.clients', { count: session.clientCount })}
                  </span>
                  <span>
                    {t('daemon.full.session.pendingPrompts', {
                      count: session.pendingPromptCount,
                    })}
                  </span>
                  <span>
                    {t('daemon.full.session.pendingPermissions', {
                      count: session.pendingPermissionCount,
                    })}
                  </span>
                  {session.hasActivePrompt && (
                    <span className={styles.activePrompt}>
                      {t('daemon.full.session.prompting')}
                    </span>
                  )}
                </div>
                {hasDiagnosticMeta && (
                  <div className={styles.chipRow}>
                    {session.currentModelId && (
                      <span className={styles.summaryChip}>
                        {`${t('daemon.full.session.model')}: `}
                        <bdi dir="ltr">{session.currentModelId}</bdi>
                      </span>
                    )}
                    {session.currentApprovalMode && (
                      <span className={styles.summaryChip}>
                        {`${t('daemon.full.session.approval')}: `}
                        <bdi dir="ltr">{session.currentApprovalMode}</bdi>
                      </span>
                    )}
                    {typeof session.eventRingBytes === 'number' && (
                      <span className={styles.summaryChip}>
                        {`${t('daemon.full.session.eventRing')}: ${formatBytes(session.eventRingBytes)}`}
                      </span>
                    )}
                    {evicted > 0 && (
                      <span
                        className={`${styles.badge} ${styles.levelWarning}`}
                      >
                        {t('daemon.full.session.evicted', { count: evicted })}
                      </span>
                    )}
                    {typeof session.maxJournalBytes === 'number' && (
                      <span className={styles.summaryChip}>
                        {`${t('daemon.full.session.journalCap')}: ${formatBytes(session.maxJournalBytes)}`}
                      </span>
                    )}
                  </div>
                )}
              </div>
            );
          })
        )}
      </DiagnosticsCard>

      <DiagnosticsCard title={t('daemon.full.workspace.title')}>
        {workspaceEntries.length === 0 ? (
          <div className={styles.empty}>{t('daemon.full.workspace.empty')}</div>
        ) : (
          workspaceEntries.map(([name, section]) => (
            <WorkspaceSectionRow key={name} name={name} section={section} />
          ))
        )}
      </DiagnosticsCard>

      <DiagnosticsCard title={t('daemon.full.auth.title')}>
        <DiagnosticsRow
          label={t('daemon.full.auth.providers')}
          value={
            full.auth.supportedDeviceFlowProviders.join(', ') ||
            t('daemon.none')
          }
        />
        <DiagnosticsRow
          label={t('daemon.full.auth.pending')}
          value={full.auth.pendingDeviceFlowCount}
        />
        <DiagnosticsRow
          label={t('daemon.full.acp.title')}
          value={full.acpConnections.length}
        />
      </DiagnosticsCard>
    </div>
  );
}
