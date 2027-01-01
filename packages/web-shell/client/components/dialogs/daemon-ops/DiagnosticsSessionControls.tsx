/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useEffect, useMemo, useRef, useState } from 'react';
import {
  ExternalLinkIcon,
  Loader2Icon,
  SquareIcon,
  UnplugIcon,
} from 'lucide-react';
import type { DaemonStatusReportSession } from '@qwen-code/sdk/daemon';
import { useI18n } from '../../../i18n';
import dialogStyles from '../DaemonStatusDialog.module.css';
import {
  DIAGNOSTICS_SESSION_FILTERS,
  classifyDiagnosticsSession,
  computeDiagnosticsSessionCounts,
  matchesDiagnosticsSessionFilter,
  type DiagnosticsSessionFilter,
} from './daemon-ops-model';
import {
  ReleaseRunningSessionError,
  formatActionError,
} from './daemon-ops-actions';
import opsStyles from './DaemonOps.module.css';

interface RowActionFeedback {
  tone: 'ok' | 'error';
  message: string;
}

export interface DiagnosticsSessionControlsProps {
  sessions: readonly DaemonStatusReportSession[];
  currentSessionId?: string;
  formatBytes: (bytes: number) => string;
  formatLastSeen: (lastSeenAt: number) => { label: string; title: string };
  onOpenSession?: (sessionId: string, workspaceCwd?: string) => void;
  onCancelSession?: (session: DaemonStatusReportSession) => Promise<void>;
  onReleaseSession?: (session: DaemonStatusReportSession) => Promise<void>;
  /** Requested external filter change; each new `key` applies its filter. */
  requestedFilter?: { filter: DiagnosticsSessionFilter; key: number };
}

export function DiagnosticsSessionControls({
  sessions,
  currentSessionId,
  formatBytes,
  formatLastSeen,
  onOpenSession,
  onCancelSession,
  onReleaseSession,
  requestedFilter,
}: DiagnosticsSessionControlsProps) {
  const { t } = useI18n();
  const mountedRef = useRef(true);
  useEffect(() => {
    // Reset on mount: StrictMode replays mount→unmount→mount and the ref
    // survives the replay, so without this the flag sticks at false and every
    // cancel/release result is dropped.
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  const [filter, setFilter] = useState<DiagnosticsSessionFilter>(
    requestedFilter?.filter ?? 'all',
  );
  const lastRequestedFilterKeyRef = useRef(requestedFilter?.key);
  useEffect(() => {
    if (!requestedFilter) return;
    if (lastRequestedFilterKeyRef.current === requestedFilter.key) return;
    lastRequestedFilterKeyRef.current = requestedFilter.key;
    setFilter(requestedFilter.filter);
  }, [requestedFilter]);
  const [confirming, setConfirming] = useState<{
    sessionId: string;
    action: 'cancel' | 'release';
  } | null>(null);
  const inFlightRef = useRef<Set<string>>(new Set());
  const [busyBySession, setBusyBySession] = useState<
    Record<string, 'cancel' | 'release'>
  >({});
  const [feedbackBySession, setFeedbackBySession] = useState<
    Record<string, RowActionFeedback>
  >({});

  const entries = useMemo(() => {
    const nowMs = Date.now();
    return sessions.map((session) =>
      classifyDiagnosticsSession(session, nowMs, currentSessionId),
    );
  }, [sessions, currentSessionId]);

  const counts = useMemo(
    () => computeDiagnosticsSessionCounts(entries),
    [entries],
  );

  const visibleEntries = useMemo(
    () =>
      entries.filter((entry) => matchesDiagnosticsSessionFilter(entry, filter)),
    [entries, filter],
  );

  useEffect(() => {
    if (!confirming) return;
    const entry = entries.find(
      (item) => item.session.sessionId === confirming.sessionId,
    );
    const stillAllowed =
      entry !== undefined &&
      (confirming.action === 'cancel' ? entry.canCancel : entry.canRelease);
    if (!stillAllowed) setConfirming(null);
  }, [confirming, entries]);

  const runSessionAction = async (
    session: DaemonStatusReportSession,
    action: 'cancel' | 'release',
  ) => {
    const handler = action === 'cancel' ? onCancelSession : onReleaseSession;
    if (!handler) return;
    // Busy state lands on the next render, so a second activation in this tick
    // would otherwise cancel/release the same session twice.
    if (inFlightRef.current.has(session.sessionId)) return;
    inFlightRef.current.add(session.sessionId);
    setConfirming(null);
    setBusyBySession((prev) => ({ ...prev, [session.sessionId]: action }));
    setFeedbackBySession((prev) => {
      const next = { ...prev };
      delete next[session.sessionId];
      return next;
    });
    try {
      await handler(session);
      if (!mountedRef.current) return;
      setFeedbackBySession((prev) => ({
        ...prev,
        [session.sessionId]: {
          tone: 'ok',
          message: t(
            action === 'cancel'
              ? 'daemonOps.sessions.action.canceled'
              : 'daemonOps.sessions.action.released',
          ),
        },
      }));
    } catch (error) {
      if (!mountedRef.current) return;
      const message =
        error instanceof ReleaseRunningSessionError
          ? t('daemonOps.sessions.action.releaseRunningRefused')
          : t('daemonOps.sessions.action.failed', {
              error: formatActionError(error),
            });
      setFeedbackBySession((prev) => ({
        ...prev,
        [session.sessionId]: { tone: 'error', message },
      }));
    } finally {
      inFlightRef.current.delete(session.sessionId);
      if (mountedRef.current) {
        setBusyBySession((prev) => {
          const next = { ...prev };
          delete next[session.sessionId];
          return next;
        });
      }
    }
  };

  if (sessions.length === 0) {
    return (
      <div className={dialogStyles.empty}>
        {t('daemon.full.sessions.empty')}
      </div>
    );
  }

  return (
    <div>
      <div
        className={opsStyles.filterBar}
        role="group"
        aria-label={t('daemonOps.sessions.filterLabel')}
        data-testid="diagnostics-session-filters"
      >
        {DIAGNOSTICS_SESSION_FILTERS.map((key) => {
          const active = filter === key;
          return (
            <button
              key={key}
              type="button"
              className={`min-h-11 sm:min-h-7 ${opsStyles.filterChip} ${active ? opsStyles.filterChipActive : ''}`}
              aria-pressed={active}
              data-testid={`diagnostics-session-filter-${key}`}
              onClick={() => setFilter(key)}
            >
              <span>
                {t(
                  key === 'background'
                    ? 'tasks.title'
                    : `daemonOps.sessions.filter.${key}`,
                )}
              </span>
              <span className={opsStyles.filterCount}>{counts[key]}</span>
            </button>
          );
        })}
      </div>

      {visibleEntries.length === 0 ? (
        <div className={dialogStyles.empty}>
          {t('daemonOps.sessions.filterEmpty')}
        </div>
      ) : (
        visibleEntries.map((entry) => {
          const { session } = entry;
          const idle = !entry.isRunning && !session.hasRunningBackgroundTasks;
          const label = session.displayName || session.sessionId;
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
          const busyAction = busyBySession[session.sessionId];
          const isBusy = busyAction !== undefined;
          const isConfirming =
            confirming?.sessionId === session.sessionId &&
            ((confirming.action === 'cancel' && entry.canCancel) ||
              (confirming.action === 'release' && entry.canRelease))
              ? confirming.action
              : null;
          const feedback = feedbackBySession[session.sessionId];
          const rowToneClass = entry.hasEvictions
            ? opsStyles.sessionRowEvicted
            : entry.hasHighRisk
              ? opsStyles.sessionRowRisk
              : '';

          return (
            <div
              key={session.sessionId}
              className={`${dialogStyles.sessionRow} ${rowToneClass}`}
              data-testid={`diagnostics-session-row-${session.sessionId}`}
            >
              <div className={dialogStyles.sessionHead}>
                <div className={opsStyles.sessionControlsHead}>
                  {onOpenSession ? (
                    <button
                      type="button"
                      className={opsStyles.sessionTitleButton}
                      aria-label={t('daemonOps.sessions.action.openAria', {
                        name: label,
                      })}
                      onClick={() =>
                        onOpenSession(session.sessionId, session.workspaceCwd)
                      }
                    >
                      {label}
                    </button>
                  ) : (
                    <div className={dialogStyles.sessionName}>{label}</div>
                  )}
                  {(entry.isCurrent || entry.riskFlags.length > 0) && (
                    <div className={opsStyles.riskBadges}>
                      {entry.isCurrent && (
                        <span className={opsStyles.currentBadge}>
                          {t('daemonOps.sessions.badge.current')}
                        </span>
                      )}
                      {entry.riskFlags.map((flag) => (
                        <span
                          key={flag.kind}
                          className={
                            flag.severity === 'error'
                              ? opsStyles.riskBadgeError
                              : opsStyles.riskBadgeWarn
                          }
                        >
                          {flag.kind === 'evicted'
                            ? t('daemonOps.sessions.badge.evicted', {
                                count: flag.count ?? 0,
                              })
                            : flag.kind === 'queued'
                              ? t('daemonOps.sessions.badge.queued', {
                                  count: flag.count ?? 0,
                                })
                              : flag.kind === 'long_held'
                                ? t('daemonOps.sessions.badge.longHeld')
                                : t(
                                    'daemonOps.sessions.badge.pendingPermissions',
                                    { count: flag.count ?? 0 },
                                  )}
                        </span>
                      ))}
                    </div>
                  )}
                </div>
                {lastSeen && (
                  <span
                    className={dialogStyles.sessionLastSeen}
                    title={lastSeen.title}
                  >
                    {`${t('daemon.full.session.lastSeen')}: ${lastSeen.label}`}
                  </span>
                )}
              </div>

              {session.workspaceCwd && (
                <div
                  className={dialogStyles.itemPath}
                  title={session.workspaceCwd}
                >
                  <bdi>{session.workspaceCwd}</bdi>
                </div>
              )}

              <div className={dialogStyles.sessionMeta}>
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
                  <span className={dialogStyles.activePrompt}>
                    {t('daemon.full.session.prompting')}
                  </span>
                )}
                {session.hasRunningBackgroundTasks && (
                  <span>{t('tasks.title')}</span>
                )}
              </div>

              {hasDiagnosticMeta && (
                <div className={dialogStyles.chipRow}>
                  {session.currentModelId && (
                    <span className={dialogStyles.summaryChip}>
                      {`${t('daemon.full.session.model')}: `}
                      <bdi dir="ltr">{session.currentModelId}</bdi>
                    </span>
                  )}
                  {session.currentApprovalMode && (
                    <span className={dialogStyles.summaryChip}>
                      {`${t('daemon.full.session.approval')}: `}
                      <bdi dir="ltr">{session.currentApprovalMode}</bdi>
                    </span>
                  )}
                  {typeof session.eventRingBytes === 'number' && (
                    <span className={dialogStyles.summaryChip}>
                      {`${t('daemon.full.session.eventRing')}: ${formatBytes(session.eventRingBytes)}`}
                    </span>
                  )}
                  {evicted > 0 && (
                    <span
                      className={`${dialogStyles.badge} ${dialogStyles.levelWarning}`}
                    >
                      {t('daemon.full.session.evicted', { count: evicted })}
                    </span>
                  )}
                  {typeof session.maxJournalBytes === 'number' && (
                    <span className={dialogStyles.summaryChip}>
                      {`${t('daemon.full.session.journalCap')}: ${formatBytes(session.maxJournalBytes)}`}
                    </span>
                  )}
                </div>
              )}

              {(onOpenSession || onCancelSession || onReleaseSession) && (
                <div className={opsStyles.rowActions}>
                  {onOpenSession && (
                    <button
                      type="button"
                      className={opsStyles.opButton}
                      onClick={() =>
                        onOpenSession(session.sessionId, session.workspaceCwd)
                      }
                    >
                      <ExternalLinkIcon size={12} aria-hidden="true" />
                      <span>{t('daemonOps.sessions.action.open')}</span>
                    </button>
                  )}
                  {entry.canCancel && onCancelSession && (
                    <button
                      type="button"
                      className={`${opsStyles.opButton} ${opsStyles.opButtonWarn}`}
                      disabled={isBusy}
                      onClick={() =>
                        setConfirming({
                          sessionId: session.sessionId,
                          action: 'cancel',
                        })
                      }
                    >
                      {busyAction === 'cancel' ? (
                        <Loader2Icon
                          size={12}
                          className={opsStyles.spin}
                          aria-hidden="true"
                        />
                      ) : (
                        <SquareIcon size={12} aria-hidden="true" />
                      )}
                      <span>
                        {busyAction === 'cancel'
                          ? t('daemonOps.sessions.action.canceling')
                          : t('daemonOps.sessions.action.cancel')}
                      </span>
                    </button>
                  )}
                  {idle && onReleaseSession && (
                    <button
                      type="button"
                      className={`${opsStyles.opButton} ${opsStyles.opButtonDanger}`}
                      disabled={isBusy || entry.isCurrent}
                      title={
                        entry.isCurrent
                          ? t(
                              'daemonOps.sessions.action.releaseCurrentDisabled',
                            )
                          : undefined
                      }
                      onClick={() =>
                        setConfirming({
                          sessionId: session.sessionId,
                          action: 'release',
                        })
                      }
                    >
                      {busyAction === 'release' ? (
                        <Loader2Icon
                          size={12}
                          className={opsStyles.spin}
                          aria-hidden="true"
                        />
                      ) : (
                        <UnplugIcon size={12} aria-hidden="true" />
                      )}
                      <span>
                        {busyAction === 'release'
                          ? t('daemonOps.sessions.action.releasing')
                          : t('daemonOps.sessions.action.release')}
                      </span>
                    </button>
                  )}
                </div>
              )}

              {isConfirming && (
                <div
                  className={opsStyles.confirmStrip}
                  role="alert"
                  data-testid={`diagnostics-session-confirm-${session.sessionId}`}
                >
                  <span className={opsStyles.confirmPrompt}>
                    {t(
                      isConfirming === 'cancel'
                        ? 'daemonOps.sessions.action.cancelPrompt'
                        : 'daemonOps.sessions.action.releasePrompt',
                    )}
                  </span>
                  <button
                    type="button"
                    className={opsStyles.opButton}
                    onClick={() => setConfirming(null)}
                  >
                    {t('daemonOps.sessions.action.back')}
                  </button>
                  <button
                    type="button"
                    className={`${opsStyles.opButton} ${
                      isConfirming === 'cancel'
                        ? opsStyles.opButtonWarn
                        : opsStyles.opButtonDanger
                    }`}
                    onClick={() => void runSessionAction(session, isConfirming)}
                  >
                    {t(
                      isConfirming === 'cancel'
                        ? 'daemonOps.sessions.action.confirmCancel'
                        : 'daemonOps.sessions.action.confirmRelease',
                    )}
                  </button>
                </div>
              )}

              {feedback && (
                <div
                  className={
                    feedback.tone === 'ok'
                      ? opsStyles.feedbackOk
                      : opsStyles.feedbackError
                  }
                  role={feedback.tone === 'ok' ? 'status' : 'alert'}
                >
                  {feedback.message}
                </div>
              )}
            </div>
          );
        })
      )}
    </div>
  );
}
