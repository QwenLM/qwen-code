/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  DaemonSessionShellTaskRuntime,
  DaemonSessionShellTaskStatus,
} from '@qwen-code/sdk/daemon';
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
import { TaskStatusActions } from '../../tasks-core/TaskStatusActions';
import { TaskStatusBadge } from '../../tasks-core/TaskStatusBadge';
import coreStyles from '../../tasks-core/tasks-core.module.css';
import { CopyValueButton } from './CopyValueButton';
import { ShellOutputViewer } from './ShellOutputViewer';
import { ShellRuntimeHealthStrip } from './ShellRuntimeHealthStrip';
import {
  formatBytes,
  formatClockTime,
  SHELL_LARGE_TAIL_BYTES,
  useLiveRuntimeMs,
} from './task-runtime-format';
import styles from './tasks-detail.module.css';

function shellStatusLabel(
  status: DaemonSessionShellTaskStatus['status'],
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

export function ShellTaskDetail({
  task,
  actions: providedActions,
}: {
  task: DaemonSessionShellTaskStatus;
  actions?: DaemonSessionActions;
}) {
  const { t, language } = useI18n();
  const contextActions = useActions();
  const actions = providedActions ?? contextActions;
  const available = useDaemonAvailability() === 'available';
  const availability = useDaemonAvailabilityController();

  const [currentTask, setCurrentTask] = useState(task);
  const [busy, setBusy] = useState(false);
  const [stopRequested, setStopRequested] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [runtime, setRuntime] = useState<DaemonSessionShellTaskRuntime | null>(
    null,
  );
  const [runtimeLoaded, setRuntimeLoaded] = useState(false);
  const [runtimeFailed, setRuntimeFailed] = useState(false);
  const [runtimeLoading, setRuntimeLoading] = useState(false);
  const [runtimeRefreshKey, setRuntimeRefreshKey] = useState(0);
  const [expandedTailBytes, setExpandedTailBytes] = useState<
    number | undefined
  >(undefined);
  const [expandingTail, setExpandingTail] = useState(false);
  const [cpuDeltaMs, setCpuDeltaMs] = useState<number | undefined>(undefined);

  const lastTaskIdRef = useRef(currentTask.id);
  const prevCpuRef = useRef<{ taskId: string; cpuTimeMs: number } | null>(null);
  const mountedRef = useRef(true);
  const activeTaskIdRef = useRef(currentTask.id);
  activeTaskIdRef.current = currentTask.id;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    setCurrentTask((current) =>
      current.id === task.id &&
      current.status !== 'running' &&
      task.status === 'running'
        ? current
        : task,
    );
  }, [task]);

  useEffect(() => {
    setActionError(null);
    setStopRequested(false);
  }, [task.id, task.status]);

  const isRunning = currentTask.status === 'running';
  const { liveRuntimeMs, now } = useLiveRuntimeMs(
    currentTask.id,
    isRunning,
    currentTask.runtimeMs,
  );

  useEffect(() => {
    if (!isRunning) {
      setCpuDeltaMs(undefined);
    }
  }, [isRunning]);

  const applyRuntimeSample = useCallback(
    (taskId: string, nextRuntime: DaemonSessionShellTaskRuntime | null) => {
      setRuntime(nextRuntime);
      setRuntimeFailed(false);
      setRuntimeLoaded(true);
      const nextCpu = nextRuntime?.cpuTimeMs;
      if (nextCpu !== undefined) {
        const prev = prevCpuRef.current;
        if (prev && prev.taskId === taskId && nextCpu >= prev.cpuTimeMs) {
          setCpuDeltaMs(nextCpu - prev.cpuTimeMs);
        }
        prevCpuRef.current = { taskId, cpuTimeMs: nextCpu };
      }
    },
    [],
  );

  useEffect(() => {
    let cancelled = false;
    let pending = false;
    const taskIdChanged = lastTaskIdRef.current !== currentTask.id;
    lastTaskIdRef.current = currentTask.id;
    if (taskIdChanged) {
      setRuntime(null);
      setRuntimeLoaded(false);
      setRuntimeFailed(false);
      setExpandedTailBytes(undefined);
      setExpandingTail(false);
      setCpuDeltaMs(undefined);
      prevCpuRef.current = null;
    }

    if (!available) {
      return () => {
        cancelled = true;
      };
    }

    const load = async () => {
      if (
        pending ||
        (availability && availability.getSnapshot() !== 'available')
      ) {
        return;
      }
      pending = true;
      setRuntimeLoading(true);
      try {
        if (stopRequested && currentTask.status === 'running') {
          try {
            const snapshot = await actions.getTasks({ silent: true });
            if (cancelled) return;
            const updatedTask = snapshot?.tasks?.find(
              (candidate): candidate is DaemonSessionShellTaskStatus =>
                candidate.kind === 'shell' && candidate.id === currentTask.id,
            );
            if (updatedTask && updatedTask.status !== 'running') {
              setCurrentTask(updatedTask);
              return;
            }
          } catch (error: unknown) {
            if (cancelled) return;
            if (!isDaemonUnavailableError(error)) {
              console.warn(
                '[web-shell] failed to refresh stopping shell task:',
                error,
              );
            }
          }
        }
        const result =
          expandedTailBytes !== undefined
            ? await actions.getTaskRuntime(currentTask.id, {
                tailBytes: expandedTailBytes,
              })
            : await actions.getTaskRuntime(currentTask.id);
        if (cancelled) return;
        applyRuntimeSample(currentTask.id, result.runtime);
      } catch (error: unknown) {
        if (cancelled) return;
        if (
          isDaemonUnavailableError(error) ||
          (availability && availability.getSnapshot() !== 'available')
        ) {
          return;
        }
        setRuntimeFailed(true);
        setRuntimeLoaded(true);
      } finally {
        pending = false;
        if (!cancelled) setRuntimeLoading(false);
      }
    };

    void load();
    if (currentTask.status !== 'running') {
      return () => {
        cancelled = true;
      };
    }
    const timer = window.setInterval(() => {
      void load();
    }, 3000);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [
    actions,
    applyRuntimeSample,
    availability,
    available,
    currentTask.id,
    currentTask.status,
    expandedTailBytes,
    runtimeRefreshKey,
    stopRequested,
  ]);

  const handleCancel = useCallback(async () => {
    if (busy || stopRequested || currentTask.status !== 'running') return;
    const requestedTaskId = currentTask.id;
    setActionError(null);
    setBusy(true);
    try {
      const result = await actions.cancelTask(requestedTaskId, 'shell');
      if (!mountedRef.current || activeTaskIdRef.current !== requestedTaskId) {
        return;
      }
      if (!result.cancelled) {
        setActionError(t('tasks.alreadyStopped'));
        return;
      }
      setStopRequested(true);
    } catch (error: unknown) {
      if (!mountedRef.current || activeTaskIdRef.current !== requestedTaskId) {
        return;
      }
      console.warn('[web-shell] failed to cancel shell task:', error);
      setActionError(t('tasks.cancelFailed'));
    } finally {
      if (mountedRef.current && activeTaskIdRef.current === requestedTaskId) {
        setBusy(false);
      }
    }
  }, [actions, busy, currentTask, stopRequested, t]);

  const handleLoadMoreTail = useCallback(() => {
    if (expandingTail || expandedTailBytes !== undefined) return;
    const requestedTaskId = currentTask.id;
    setExpandingTail(true);
    actions
      .getTaskRuntime(requestedTaskId, { tailBytes: SHELL_LARGE_TAIL_BYTES })
      .then((result) => {
        if (
          !mountedRef.current ||
          activeTaskIdRef.current !== requestedTaskId
        ) {
          return;
        }
        setExpandedTailBytes(SHELL_LARGE_TAIL_BYTES);
        applyRuntimeSample(requestedTaskId, result.runtime);
      })
      .catch(() => {
        if (
          !mountedRef.current ||
          activeTaskIdRef.current !== requestedTaskId
        ) {
          return;
        }
        setRuntimeFailed(true);
      })
      .finally(() => {
        if (mountedRef.current && activeTaskIdRef.current === requestedTaskId) {
          setExpandingTail(false);
        }
      });
  }, [
    actions,
    applyRuntimeSample,
    currentTask.id,
    expandedTailBytes,
    expandingTail,
  ]);

  const handleFetchDownloadText = useCallback(async (): Promise<string> => {
    const fallback = runtime?.outputTail ?? '';
    if (!runtime?.outputTailTruncated || expandedTailBytes !== undefined) {
      return fallback;
    }
    const requestedTaskId = currentTask.id;
    try {
      const result = await actions.getTaskRuntime(requestedTaskId, {
        tailBytes: SHELL_LARGE_TAIL_BYTES,
      });
      if (
        mountedRef.current &&
        activeTaskIdRef.current === requestedTaskId &&
        result.runtime?.outputTail
      ) {
        setExpandedTailBytes(SHELL_LARGE_TAIL_BYTES);
        applyRuntimeSample(requestedTaskId, result.runtime);
        return result.runtime.outputTail;
      }
    } catch {
      // Fall back to the already-loaded tail so download still succeeds.
    }
    return fallback;
  }, [
    actions,
    applyRuntimeSample,
    currentTask.id,
    expandedTailBytes,
    runtime?.outputTail,
    runtime?.outputTailTruncated,
  ]);

  const quietMs = isRunning
    ? runtime?.outputModifiedAt !== undefined
      ? Math.min(Math.max(0, now - runtime.outputModifiedAt), liveRuntimeMs)
      : liveRuntimeMs
    : undefined;
  const stopping = busy || stopRequested;

  return (
    <div className={styles.detailRoot}>
      <div className={styles.overview}>
        <div className={styles.headingRow}>
          <div className={styles.description}>
            {currentTask.description &&
            currentTask.description.trim() !== currentTask.command.trim()
              ? currentTask.description
              : t('tasks.kind.shell')}
          </div>
          <TaskStatusActions>
            <TaskStatusBadge
              status={currentTask.status}
              label={shellStatusLabel(currentTask.status, t)}
            />
            {isRunning && (
              <button
                type="button"
                className={coreStyles.stopButton}
                disabled={stopping}
                onClick={() => void handleCancel()}
              >
                {t(stopping ? 'tasks.action.stopping' : 'tasks.action.stop')}
              </button>
            )}
          </TaskStatusActions>
        </div>
        {stopRequested && isRunning && (
          <div
            className={styles.stoppingNotice}
            role="status"
            data-shell-stopping-notice="true"
          >
            {t('tasks.obs.stoppingNotice')}
          </div>
        )}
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
          <pre className={styles.commandBlock}>{currentTask.command}</pre>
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
        {(currentTask.pid !== undefined ||
          currentTask.exitCode !== undefined ||
          (isRunning && runtime?.memoryBytes !== undefined)) && (
          <div className={styles.inlineMetrics}>
            {currentTask.pid !== undefined && (
              <span className={styles.inlineMetric}>
                <span className={styles.inlineLabel}>
                  {t('tasks.detail.pid')}
                </span>
                <span className={styles.inlineValue}>
                  {String(currentTask.pid)}
                </span>
              </span>
            )}
            {currentTask.exitCode !== undefined && (
              <span className={styles.inlineMetric}>
                <span className={styles.inlineLabel}>
                  {t('tasks.detail.exitCode')}
                </span>
                <span className={styles.inlineValue}>
                  {String(currentTask.exitCode)}
                </span>
              </span>
            )}
            {isRunning && runtime?.memoryBytes !== undefined && (
              <span className={styles.inlineMetric}>
                <span className={styles.inlineLabel}>
                  {t('tasks.detail.residentMemory')}
                </span>
                <span className={styles.inlineValue}>
                  {formatBytes(runtime.memoryBytes)}
                </span>
              </span>
            )}
          </div>
        )}
        {runtimeLoaded && (
          <ShellRuntimeHealthStrip
            running={isRunning}
            runtime={runtime}
            cpuDeltaMs={cpuDeltaMs}
            quietMs={quietMs}
          />
        )}
      </div>

      <div className={styles.fields}>
        <div className={styles.section}>
          <div className={styles.sectionHeader}>
            <span className={styles.sectionLabel}>
              {t('tasks.detail.workingDir')}
            </span>
            <CopyValueButton
              value={currentTask.cwd}
              label={t('tasks.detail.workingDir')}
            />
          </div>
          <div className={styles.fieldValue} dir="ltr">
            {currentTask.cwd}
          </div>
        </div>
        {currentTask.outputFile && (
          <div className={styles.section}>
            <div className={styles.sectionHeader}>
              <span className={styles.sectionLabel}>
                {t('tasks.detail.outputFile')}
              </span>
              <CopyValueButton
                value={currentTask.outputFile}
                label={t('tasks.detail.outputFile')}
              />
            </div>
            <div className={styles.fieldValue} dir="ltr">
              {currentTask.outputFile}
            </div>
          </div>
        )}
      </div>

      {runtimeLoaded && (
        <ShellOutputViewer
          taskId={currentTask.id}
          running={isRunning}
          runtime={runtime}
          runtimeFailed={runtimeFailed}
          runtimeLoading={runtimeLoading}
          expandedTailLoaded={expandedTailBytes !== undefined}
          expandingTail={expandingTail}
          onRetry={() => setRuntimeRefreshKey((key) => key + 1)}
          onLoadMoreTail={handleLoadMoreTail}
          onFetchDownloadText={handleFetchDownloadText}
        />
      )}

      {currentTask.error && (
        <div className={styles.errorBox}>
          <div className={styles.sectionLabel}>{t('tasks.detail.error')}</div>
          <div>{currentTask.error}</div>
        </div>
      )}
    </div>
  );
}
