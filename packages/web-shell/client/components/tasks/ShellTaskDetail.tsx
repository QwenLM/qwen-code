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
import { sanitizeControlChars } from '../messages/toolFormatting';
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

const HEALTH_CACHE_MIN_DELTA_MS = 2_000;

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
  const [manualRetryPending, setManualRetryPending] = useState(false);
  const [runtimeRefreshKey, setRuntimeRefreshKey] = useState(0);
  const [expandedTailLoaded, setExpandedTailLoaded] = useState(false);
  const [expandingTail, setExpandingTail] = useState(false);
  const [cpuDeltaMs, setCpuDeltaMs] = useState<number | undefined>(undefined);

  const lastTaskIdRef = useRef(currentTask.id);
  const expandedTailBytesRef = useRef<number | undefined>(undefined);
  const runtimeSampledAtRef = useRef<number | null>(null);
  const prevCpuRef = useRef<{
    taskId: string;
    cpuTimeMs: number;
    sampledAt: number;
    serverSampledAt?: number;
  } | null>(null);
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
      const sampledAt = Date.now();
      setRuntime(nextRuntime);
      setRuntimeFailed(false);
      setRuntimeLoaded(true);
      runtimeSampledAtRef.current = sampledAt;
      const nextCpu = nextRuntime?.cpuTimeMs;
      const serverSampledAt = nextRuntime?.processSampledAt;
      if (nextCpu !== undefined) {
        const prev = prevCpuRef.current;
        if (!prev || prev.taskId !== taskId) {
          prevCpuRef.current = {
            taskId,
            cpuTimeMs: nextCpu,
            sampledAt,
            serverSampledAt,
          };
        } else if (
          serverSampledAt !== undefined &&
          prev.serverSampledAt !== undefined &&
          serverSampledAt === prev.serverSampledAt
        ) {
          // Exact server-side 2s cache hit: same underlying OS probe sample,
          // so do not assert CPU activity or idleness from a zero-length delta.
          return;
        } else if (nextCpu > prev.cpuTimeMs) {
          setCpuDeltaMs(nextCpu - prev.cpuTimeMs);
          prevCpuRef.current = {
            taskId,
            cpuTimeMs: nextCpu,
            sampledAt,
            serverSampledAt,
          };
        } else if (nextCpu < prev.cpuTimeMs) {
          setCpuDeltaMs(undefined);
          prevCpuRef.current = {
            taskId,
            cpuTimeMs: nextCpu,
            sampledAt,
            serverSampledAt,
          };
        } else if (
          (serverSampledAt !== undefined &&
            prev.serverSampledAt !== undefined &&
            serverSampledAt !== prev.serverSampledAt) ||
          sampledAt - prev.sampledAt >= HEALTH_CACHE_MIN_DELTA_MS
        ) {
          setCpuDeltaMs(0);
          prevCpuRef.current = {
            taskId,
            cpuTimeMs: nextCpu,
            sampledAt,
            serverSampledAt,
          };
        }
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
      setManualRetryPending(false);
      expandedTailBytesRef.current = undefined;
      setExpandedTailLoaded(false);
      setExpandingTail(false);
      setCpuDeltaMs(undefined);
      runtimeSampledAtRef.current = null;
      prevCpuRef.current = null;
    }

    if (!available) {
      setManualRetryPending(false);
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
        const expandedTailBytes = expandedTailBytesRef.current;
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
        if (!cancelled) setManualRetryPending(false);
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
    if (expandingTail || expandedTailLoaded) return;
    const requestedTaskId = currentTask.id;
    const previousTailLength = runtime?.outputTail?.length ?? 0;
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
        const nextTailLength = result.runtime?.outputTail?.length ?? 0;
        if (
          result.runtime?.outputTailTruncated !== true ||
          nextTailLength > previousTailLength
        ) {
          expandedTailBytesRef.current = SHELL_LARGE_TAIL_BYTES;
          setExpandedTailLoaded(true);
        }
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
    expandedTailLoaded,
    expandingTail,
    runtime?.outputTail?.length,
  ]);

  const handleFetchDownloadText = useCallback(async (): Promise<{
    text: string;
    truncated: boolean;
  }> => {
    const fallback = runtime?.outputTail ?? '';
    const fallbackTruncated = runtime?.outputTailTruncated === true;
    if (!fallbackTruncated || expandedTailBytesRef.current !== undefined) {
      return { text: fallback, truncated: fallbackTruncated };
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
        const nextTail = result.runtime.outputTail;
        if (
          result.runtime.outputTailTruncated !== true ||
          nextTail.length > fallback.length
        ) {
          expandedTailBytesRef.current = SHELL_LARGE_TAIL_BYTES;
          setExpandedTailLoaded(true);
        }
        applyRuntimeSample(requestedTaskId, result.runtime);
        return {
          text: nextTail,
          truncated: result.runtime.outputTailTruncated === true,
        };
      }
    } catch {
      // Fall back to the already-loaded tail so download still succeeds.
    }
    return { text: fallback, truncated: fallbackTruncated };
  }, [
    actions,
    applyRuntimeSample,
    currentTask.id,
    runtime?.outputTail,
    runtime?.outputTailTruncated,
  ]);

  const quietMs = isRunning
    ? runtime?.outputAgeMs !== undefined && runtimeSampledAtRef.current !== null
      ? Math.min(
          liveRuntimeMs,
          runtime.outputAgeMs + Math.max(0, now - runtimeSampledAtRef.current),
        )
      : runtime?.outputModifiedAt !== undefined
        ? Math.min(Math.max(0, now - runtime.outputModifiedAt), liveRuntimeMs)
        : liveRuntimeMs
    : undefined;
  const stopping = busy || stopRequested;
  const displayDescription = sanitizeControlChars(currentTask.description);
  const displayCommand = sanitizeControlChars(currentTask.command);
  const displayCwd = sanitizeControlChars(currentTask.cwd);
  const displayOutputFile = currentTask.outputFile
    ? sanitizeControlChars(currentTask.outputFile)
    : undefined;
  const trimmedSignal =
    currentTask.signal !== undefined && currentTask.signal !== 0
      ? String(currentTask.signal).trim()
      : '';
  const displaySignal =
    trimmedSignal !== '' ? sanitizeControlChars(trimmedSignal) : '';

  return (
    <div className={styles.detailRoot}>
      <div className={styles.overview}>
        <div className={styles.headingRow}>
          <div className={styles.description}>
            {displayDescription.trim() !== '' &&
            displayDescription.trim() !== displayCommand.trim()
              ? displayDescription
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
        {(currentTask.pid !== undefined ||
          currentTask.exitCode !== undefined ||
          displaySignal !== '' ||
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
            {displaySignal !== '' && (
              <span className={styles.inlineMetric}>
                <span className={styles.inlineLabel}>
                  {t('tasks.detail.signal')}
                </span>
                <span className={styles.inlineValue} dir="ltr">
                  {displaySignal}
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
            {displayCwd}
          </div>
        </div>
        {displayOutputFile && (
          <div className={styles.section}>
            <div className={styles.sectionHeader}>
              <span className={styles.sectionLabel}>
                {t('tasks.detail.outputFile')}
              </span>
              <CopyValueButton
                value={currentTask.outputFile ?? ''}
                label={t('tasks.detail.outputFile')}
              />
            </div>
            <div className={styles.fieldValue} dir="ltr">
              {displayOutputFile}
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
          retrying={manualRetryPending}
          expandedTailLoaded={expandedTailLoaded}
          expandingTail={expandingTail}
          onRetry={() => {
            if (manualRetryPending) return;
            setManualRetryPending(true);
            setRuntimeRefreshKey((key) => key + 1);
          }}
          onLoadMoreTail={handleLoadMoreTail}
          onFetchDownloadText={handleFetchDownloadText}
        />
      )}

      {currentTask.error && (
        <div className={styles.errorBox}>
          <div className={styles.sectionLabel}>{t('tasks.detail.error')}</div>
          <div>{sanitizeControlChars(currentTask.error)}</div>
        </div>
      )}
    </div>
  );
}
