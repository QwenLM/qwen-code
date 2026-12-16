/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createContext, useContext, useEffect, useRef, useState } from 'react';
import type {
  DaemonSessionShellTaskStatus,
  DaemonSessionTaskRuntimeStatus,
  DaemonSessionTaskWithWorkflowStatus,
} from '@qwen-code/sdk/daemon';
import { useSharedNow } from '../../hooks/useSharedNow';
import { useI18n } from '../../i18n';
import { formatRuntime } from '../../utils/formatRuntime';
import { sanitizeControlChars } from '../messages/toolFormatting';
import { formatCpuDuration } from './task-runtime-format';
import styles from './RunningShellHealth.module.css';

const FRESH_MS = 10_000;

type Sample = {
  at: number;
  outputAge?: number;
  cpu?: number;
  probe?: number;
  idle?: boolean;
};

export function createShellHealthChannel(sessionId?: string) {
  const listeners = new Map<string, (sample?: Sample) => void>();
  return {
    subscribe(id: string, listener: (sample?: Sample) => void) {
      listeners.set(id, listener);
      return () => {
        listeners.delete(id);
      };
    },
    publish({
      sessionId: source,
      taskId,
      runtime,
      task,
    }: DaemonSessionTaskRuntimeStatus) {
      if (!sessionId || source !== sessionId || !taskId) return;
      listeners.get(taskId)?.(
        runtime && (!task || task.status === 'running')
          ? {
              at: Date.now(),
              outputAge:
                runtime.outputBytes === 0 ? undefined : runtime.outputAgeMs,
              cpu: runtime.cpuTimeMs,
              probe: runtime.processSampledAt,
            }
          : undefined,
      );
    },
  };
}

export const ShellHealthContext = createContext<ReturnType<
  typeof createShellHealthChannel
> | null>(null);

function ShellRow({
  task,
  now,
  receivedAt,
}: {
  task: DaemonSessionShellTaskStatus;
  now: number;
  receivedAt: number;
}) {
  const { t } = useI18n();
  const channel = useContext(ShellHealthContext);
  const [sample, setSample] = useState<Sample>();
  const anchorRef = useRef({
    taskId: task.id,
    runtimeMs: task.runtimeMs,
    at: receivedAt,
  });
  // Conditional tasks snapshots (304) reuse the previous runtimeMs, so only a
  // changed runtimeMs re-anchors the local elapsed clock.
  if (
    anchorRef.current.taskId !== task.id ||
    anchorRef.current.runtimeMs !== task.runtimeMs
  ) {
    anchorRef.current = {
      taskId: task.id,
      runtimeMs: task.runtimeMs,
      at: receivedAt,
    };
  }
  const elapsed = Math.max(0, now - anchorRef.current.at);
  useEffect(
    () =>
      channel?.subscribe(task.id, (next) => {
        setSample((prev) => {
          if (!next || !prev || next.at - prev.at >= FRESH_MS) return next;
          if (
            next.cpu !== undefined &&
            next.cpu === prev.cpu &&
            next.probe !== undefined &&
            next.probe === prev.probe
          ) {
            // Exact server-side probe cache hit: keep the previous verdict
            // instead of flipping between idle and active on the same sample.
            return { ...next, idle: prev.idle };
          }
          return {
            ...next,
            idle:
              next.cpu !== undefined &&
              next.cpu === prev.cpu &&
              next.probe !== undefined &&
              prev.probe !== undefined &&
              next.probe > prev.probe,
          };
        });
      }),
    [channel, task.id],
  );
  const evidence = sample && now - sample.at < FRESH_MS ? sample : undefined;
  const title = sanitizeControlChars(
    (task.description?.trim() || task.command || task.id).slice(0, 160),
  );
  return (
    <div className={styles.row}>
      <span>{t('runningCommands.health.background')}</span>
      <bdi className={styles.title} title={title}>
        {title}
      </bdi>
      <bdi>{formatRuntime(task.runtimeMs + elapsed)}</bdi>
      {evidence?.outputAge !== undefined && evidence.outputAge >= 0 && (
        <span>
          {t('runningCommands.health.output', {
            duration: formatRuntime(
              evidence.outputAge + Math.max(0, now - evidence.at),
            ),
          })}
        </span>
      )}
      {evidence?.cpu !== undefined && evidence.cpu >= 0 && (
        <span>
          {evidence.idle
            ? t('runningCommands.health.idle')
            : `${t('tasks.obs.cpuTime')}: ${formatCpuDuration(evidence.cpu)}`}
        </span>
      )}
    </div>
  );
}

export function RunningShellHealth({
  tasks,
  receivedAt,
}: {
  tasks: readonly DaemonSessionTaskWithWorkflowStatus[];
  receivedAt: number;
}) {
  const shells = tasks.filter(
    (task): task is DaemonSessionShellTaskStatus =>
      task.kind === 'shell' && task.status === 'running',
  );
  const now = useSharedNow(shells.length > 0);
  const elapsed = Math.max(0, now - receivedAt);
  if (!shells.length || !receivedAt || elapsed >= FRESH_MS) return null;
  return (
    <div className={styles.summary} data-testid="running-shell-health">
      {shells.map((task) => (
        <ShellRow key={task.id} task={task} now={now} receivedAt={receivedAt} />
      ))}
    </div>
  );
}
