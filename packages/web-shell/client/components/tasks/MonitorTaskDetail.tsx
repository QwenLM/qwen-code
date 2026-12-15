/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import type { DaemonSessionMonitorTaskStatus } from '@qwen-code/sdk/daemon';
import {
  useActions,
  type DaemonSessionActions,
} from '@qwen-code/web-shell/daemon-react-sdk';
import {
  useDaemonAvailability,
  useDaemonAvailabilityController,
} from '../../daemon/availability-context.js';
import { isDaemonUnavailableError } from '../../daemon/availability.js';
import { useI18n } from '../../i18n';
import { formatRuntime } from '../../utils/formatRuntime';
import { isSessionDisconnectedError } from '../../utils/sessionErrors';
import { sanitizeControlChars } from '../messages/toolFormatting';
import { TaskStatusActions } from '../../tasks-core/TaskStatusActions';
import { TaskStatusBadge } from '../../tasks-core/TaskStatusBadge';
import coreStyles from '../../tasks-core/tasks-core.module.css';
import { CopyValueButton } from './CopyValueButton';
import { MonitorEventsViewer } from './MonitorEventsViewer';
import { formatClockTime, useLiveRuntimeMs } from './task-runtime-format';
import styles from './tasks-detail.module.css';

const MONITOR_POLL_INTERVAL_MS = 3000;

function monitorStatusLabel(
  status: DaemonSessionMonitorTaskStatus['status'],
  t: ReturnType<typeof useI18n>['t'],
): string {
  switch (status) {
    case 'running':
      return t('tasks.running');
    case 'completed':
      return t('tasks.completed');
    case 'failed':
      return t('tasks.failed');
    case 'cancelled':
      return t('tasks.cancelled');
    default:
      return status;
  }
}

export function MonitorTaskDetail({
  task,
  actions: providedActions,
}: {
  task: DaemonSessionMonitorTaskStatus;
  actions?: DaemonSessionActions;
}) {
  const { t, language } = useI18n();
  const contextActions = useActions();
  const actions = providedActions ?? contextActions;
  const available = useDaemonAvailability() === 'available';
  const availability = useDaemonAvailabilityController();

  const [currentTask, setCurrentTask] = useState(task);
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [settledEventsFailed, setSettledEventsFailed] = useState(false);
  const [settledEventsLoading, setSettledEventsLoading] = useState(false);
  const [settledEventsRefreshKey, setSettledEventsRefreshKey] = useState(0);

  const mountedRef = useRef(true);
  const activeTaskIdRef = useRef(currentTask.id);
  activeTaskIdRef.current = currentTask.id;
  const pausedByUnavailableRef = useRef(false);
  const settledEventsRequestedForRef = useRef<string | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    setCurrentTask((current) => {
      if (
        current.id === task.id &&
        current.status !== 'running' &&
        task.status === 'running'
      ) {
        return current;
      }
      // Preserve an already-loaded event ring when a background `/tasks` list
      // poll (without `includeMonitorEvents=true`) sends an event-less settled
      // snapshot for the same monitor.
      if (
        current.id === task.id &&
        task.recentEvents === undefined &&
        current.recentEvents !== undefined
      ) {
        return { ...task, recentEvents: current.recentEvents };
      }
      return task;
    });
  }, [task]);

  useEffect(() => {
    setActionError(null);
  }, [task.id, task.status]);

  useEffect(() => {
    setSettledEventsFailed(false);
    setSettledEventsLoading(false);
  }, [task.id]);

  const isRunning = currentTask.status === 'running';
  const { liveRuntimeMs } = useLiveRuntimeMs(
    currentTask.id,
    isRunning,
    currentTask.runtimeMs,
  );
  const liveRuntimeMsRef = useRef(liveRuntimeMs);
  liveRuntimeMsRef.current = liveRuntimeMs;

  // Independent 3-second polling while running, respecting daemon availability
  // and task/session switches. Intentionally waits for the first interval tick
  // because the parent panel passes a fresh snapshot on mount.
  useEffect(() => {
    if (!available) {
      pausedByUnavailableRef.current = true;
      return;
    }
    if (!isRunning) {
      pausedByUnavailableRef.current = false;
      return;
    }

    let cancelled = false;
    let inFlight = false;
    const targetTaskId = currentTask.id;

    const poll = async () => {
      if (
        cancelled ||
        inFlight ||
        typeof actions.getTasks !== 'function' ||
        (availability && availability.getSnapshot() !== 'available')
      ) {
        return;
      }
      inFlight = true;
      try {
        const snapshot = await actions.getTasks({
          silent: true,
          includeMonitorEvents: true,
        });
        if (cancelled || activeTaskIdRef.current !== targetTaskId) return;
        const list = snapshot?.tasks;
        if (!Array.isArray(list)) return;
        const updated = list.find(
          (candidate): candidate is DaemonSessionMonitorTaskStatus =>
            candidate.kind === 'monitor' && candidate.id === targetTaskId,
        );
        if (!updated) return;
        setCurrentTask((prev) =>
          prev.id === updated.id &&
          prev.status !== 'running' &&
          updated.status === 'running'
            ? prev
            : updated,
        );
      } catch (error: unknown) {
        if (
          cancelled ||
          isDaemonUnavailableError(error) ||
          isSessionDisconnectedError(error) ||
          (availability && availability.getSnapshot() !== 'available')
        ) {
          return;
        }
        console.warn('[web-shell] failed to refresh monitor task:', error);
      } finally {
        inFlight = false;
      }
    };

    if (pausedByUnavailableRef.current) {
      pausedByUnavailableRef.current = false;
      void poll();
    }

    const timer = window.setInterval(() => {
      void poll();
    }, MONITOR_POLL_INTERVAL_MS);

    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [actions, availability, available, currentTask.id, isRunning]);

  const missingSettledEvents =
    !isRunning &&
    currentTask.eventCount > 0 &&
    currentTask.recentEvents === undefined;
  useEffect(() => {
    if (
      !available ||
      !missingSettledEvents ||
      settledEventsRequestedForRef.current === currentTask.id ||
      typeof actions.getTasks !== 'function'
    ) {
      return;
    }
    let cancelled = false;
    const targetTaskId = currentTask.id;
    settledEventsRequestedForRef.current = targetTaskId;
    setSettledEventsLoading(true);
    setSettledEventsFailed(false);
    Promise.resolve(
      actions.getTasks({ silent: true, includeMonitorEvents: true }),
    )
      .then((snapshot) => {
        if (cancelled || activeTaskIdRef.current !== targetTaskId) return;
        setSettledEventsFailed(false);
        const updated = snapshot?.tasks?.find(
          (candidate): candidate is DaemonSessionMonitorTaskStatus =>
            candidate.kind === 'monitor' && candidate.id === targetTaskId,
        );
        if (!updated) return;
        setCurrentTask((prev) =>
          prev.id === updated.id &&
          prev.status !== 'running' &&
          updated.status === 'running'
            ? prev
            : updated,
        );
      })
      .catch((error: unknown) => {
        if (
          isDaemonUnavailableError(error) ||
          isSessionDisconnectedError(error)
        ) {
          if (settledEventsRequestedForRef.current === targetTaskId) {
            settledEventsRequestedForRef.current = null;
          }
          return;
        }
        if (cancelled || activeTaskIdRef.current !== targetTaskId) return;
        setSettledEventsFailed(true);
        console.warn('[web-shell] failed to load monitor events:', error);
      })
      .finally(() => {
        if (!cancelled && activeTaskIdRef.current === targetTaskId) {
          setSettledEventsLoading(false);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [
    actions,
    available,
    currentTask.id,
    missingSettledEvents,
    settledEventsRefreshKey,
  ]);

  const handleRetrySettledEvents = useCallback(() => {
    if (settledEventsLoading) return;
    if (settledEventsRequestedForRef.current === currentTask.id) {
      settledEventsRequestedForRef.current = null;
    }
    setSettledEventsFailed(false);
    setSettledEventsRefreshKey((key) => key + 1);
  }, [currentTask.id, settledEventsLoading]);

  const handleCancel = useCallback(async () => {
    if (busy || currentTask.status !== 'running') return;
    const requestedTaskId = currentTask.id;
    setActionError(null);
    setBusy(true);
    try {
      const result = await actions.cancelTask(requestedTaskId, 'monitor');
      if (!mountedRef.current || activeTaskIdRef.current !== requestedTaskId) {
        return;
      }
      if (!result.cancelled) {
        setActionError(t('tasks.alreadyStopped'));
        return;
      }
      settledEventsRequestedForRef.current = requestedTaskId;
      const stoppedRuntimeMs = liveRuntimeMsRef.current;
      setCurrentTask((prev) =>
        prev.id === requestedTaskId
          ? {
              ...prev,
              status: 'cancelled',
              endTime: Date.now(),
              runtimeMs: Math.max(prev.runtimeMs, stoppedRuntimeMs),
            }
          : prev,
      );
      setActionError(null);
      if (typeof actions.getTasks === 'function') {
        try {
          const snapshot = await actions.getTasks({
            silent: true,
            includeMonitorEvents: true,
          });
          if (
            !mountedRef.current ||
            activeTaskIdRef.current !== requestedTaskId
          ) {
            return;
          }
          const updatedTask = snapshot?.tasks?.find(
            (candidate): candidate is DaemonSessionMonitorTaskStatus =>
              candidate.kind === 'monitor' && candidate.id === requestedTaskId,
          );
          if (updatedTask && updatedTask.status !== 'running') {
            setCurrentTask(updatedTask);
          }
        } catch (error: unknown) {
          if (
            isDaemonUnavailableError(error) ||
            isSessionDisconnectedError(error)
          ) {
            if (settledEventsRequestedForRef.current === requestedTaskId) {
              settledEventsRequestedForRef.current = null;
            }
          }
          console.warn('[web-shell] failed to refresh stopped monitor:', error);
        }
      }
    } catch (error: unknown) {
      if (!mountedRef.current || activeTaskIdRef.current !== requestedTaskId) {
        return;
      }
      console.warn('[web-shell] failed to cancel monitor:', error);
      setActionError(t('tasks.cancelFailed'));
    } finally {
      if (mountedRef.current && activeTaskIdRef.current === requestedTaskId) {
        setBusy(false);
      }
    }
  }, [actions, busy, currentTask, t]);

  const displayDescription = sanitizeControlChars(currentTask.description);
  const displayCommand = sanitizeControlChars(currentTask.command);
  const displayCwd = currentTask.cwd
    ? sanitizeControlChars(currentTask.cwd)
    : undefined;

  return (
    <div className={styles.detailRoot}>
      <div className={styles.overview}>
        <div className={styles.headingRow}>
          <div className={styles.description}>
            {displayDescription.trim() !== '' &&
            displayDescription.trim() !== displayCommand.trim()
              ? displayDescription
              : t('tasks.kind.monitor')}
          </div>
          <TaskStatusActions>
            <TaskStatusBadge
              status={currentTask.status}
              label={monitorStatusLabel(currentTask.status, t)}
            />
            {isRunning && (
              <button
                type="button"
                className={coreStyles.stopButton}
                disabled={busy}
                onClick={() => void handleCancel()}
              >
                {t(busy ? 'tasks.action.stopping' : 'tasks.action.stop')}
              </button>
            )}
          </TaskStatusActions>
        </div>

        <div className={styles.section}>
          <div className={styles.sectionHeader}>
            <span className={styles.sectionLabel}>
              {t('tasks.detail.command')}
            </span>
            <CopyValueButton
              value={currentTask.command}
              label={t('tasks.detail.command')}
            />
          </div>
          <pre className={styles.commandBlock}>{displayCommand}</pre>
        </div>

        {actionError && <div className={styles.actionError}>{actionError}</div>}

        <div className={styles.inlineMetrics}>
          <span className={styles.inlineMetric}>
            <span className={styles.inlineLabel}>
              {t('tasks.detail.startedAt')}
            </span>
            <span className={styles.inlineValue}>
              {formatClockTime(currentTask.startTime, language)}
            </span>
          </span>
          <span className={styles.inlineMetric}>
            <span className={styles.inlineLabel}>
              {t('tasks.detail.endedAt')}
            </span>
            <span className={styles.inlineValue}>
              {currentTask.endTime !== undefined
                ? formatClockTime(currentTask.endTime, language)
                : '—'}
            </span>
          </span>
          <span className={styles.inlineMetric}>
            <span className={styles.inlineLabel}>
              {t('tasks.detail.totalDuration')}
            </span>
            <span className={styles.inlineValue}>
              {formatRuntime(liveRuntimeMs)}
            </span>
          </span>
        </div>

        <div className={styles.metricsGrid}>
          <div className={styles.metricCard}>
            <div className={styles.metricValue}>
              {currentTask.maxEvents !== undefined && currentTask.maxEvents > 0
                ? t('tasks.obs.monitorQuotaValue', {
                    count: currentTask.eventCount,
                    max: currentTask.maxEvents,
                  })
                : String(currentTask.eventCount)}
            </div>
            <div className={styles.metricLabel}>
              {t('tasks.detail.eventCount')}
            </div>
          </div>
          {currentTask.pid !== undefined && (
            <div className={styles.metricCard}>
              <div className={styles.metricValue}>
                {String(currentTask.pid)}
              </div>
              <div className={styles.metricLabel}>{t('tasks.detail.pid')}</div>
            </div>
          )}
          {currentTask.eventCount > 0 && currentTask.lastEventTime > 0 && (
            <div className={styles.metricCard}>
              <div className={styles.metricValue}>
                {formatClockTime(currentTask.lastEventTime, language)}
              </div>
              <div className={styles.metricLabel}>
                {t('tasks.detail.lastEvent')}
              </div>
            </div>
          )}
          {currentTask.droppedLines > 0 && (
            <div className={styles.metricCard}>
              <div className={styles.metricValue}>
                {String(currentTask.droppedLines)}
              </div>
              <div className={styles.metricLabel}>
                {t('tasks.detail.droppedCount')}
              </div>
            </div>
          )}
          {currentTask.exitCode !== undefined && (
            <div className={styles.metricCard}>
              <div className={styles.metricValue}>
                {String(currentTask.exitCode)}
              </div>
              <div className={styles.metricLabel}>
                {t('tasks.detail.exitCode')}
              </div>
            </div>
          )}
        </div>
      </div>

      {displayCwd && (
        <div className={styles.fields}>
          <div className={styles.section}>
            <div className={styles.sectionHeader}>
              <span className={styles.sectionLabel}>
                {t('tasks.detail.workingDir')}
              </span>
              <CopyValueButton
                value={currentTask.cwd ?? ''}
                label={t('tasks.detail.workingDir')}
              />
            </div>
            <div className={styles.fieldValue} dir="ltr">
              {displayCwd}
            </div>
          </div>
        </div>
      )}

      <MonitorEventsViewer
        task={currentTask}
        liveRuntimeMs={liveRuntimeMs}
        eventsLoadFailed={settledEventsFailed}
        eventsRetrying={settledEventsLoading}
        onRetryEvents={handleRetrySettledEvents}
      />

      {currentTask.error && (
        <div className={styles.errorBox}>
          <div className={styles.sectionLabel}>{t('tasks.detail.error')}</div>
          <div>{sanitizeControlChars(currentTask.error)}</div>
        </div>
      )}
    </div>
  );
}
