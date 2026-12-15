/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { DaemonSessionShellTaskRuntime } from '@qwen-code/sdk/daemon';
import { useI18n } from '../../i18n';
import { formatRuntime } from '../../utils/formatRuntime';
import { sanitizeControlChars } from '../messages/toolFormatting';
import {
  formatCpuDuration,
  formatDeltaMs,
  processStateI18nKey,
  processStateTone,
  SHELL_SILENCE_WARNING_THRESHOLD_MS,
} from './task-runtime-format';
import styles from './tasks-detail.module.css';

export function ShellRuntimeHealthStrip({
  running,
  runtime,
  cpuDeltaMs,
  quietMs,
}: {
  running: boolean;
  runtime: DaemonSessionShellTaskRuntime | null;
  cpuDeltaMs: number | undefined;
  quietMs: number | undefined;
}) {
  const { t } = useI18n();
  if (!runtime) return null;

  const redirectedTarget = runtime.outputRedirectedTarget
    ? sanitizeControlChars(runtime.outputRedirectedTarget)
    : undefined;
  const isEmptyCapturedOutput =
    !runtime.outputTail &&
    (runtime.outputBytes === undefined || runtime.outputBytes === 0);
  const suppressQuietForRedirectedStream =
    Boolean(redirectedTarget) && !isEmptyCapturedOutput;
  const stateKey = running ? processStateI18nKey(runtime.processState) : null;
  const hasCpu = running && runtime.cpuTimeMs !== undefined;
  const children = running ? (runtime.childProcesses ?? []) : [];
  const childCount = running
    ? (runtime.childProcessCount ?? children.length)
    : 0;
  const showQuietBadge =
    running &&
    quietMs !== undefined &&
    quietMs >= 1000 &&
    !suppressQuietForRedirectedStream;
  const showQuietWarning =
    showQuietBadge && quietMs >= SHELL_SILENCE_WARNING_THRESHOLD_MS;

  const hasHealthSignals =
    Boolean(stateKey) || hasCpu || children.length > 0 || showQuietBadge;
  const hasRedirectNotice = Boolean(redirectedTarget);

  if (!hasHealthSignals && !hasRedirectNotice) return null;

  const childHeader =
    childCount > children.length
      ? t('tasks.obs.childProcessesOf', {
          shown: children.length,
          total: childCount,
        })
      : `${t('tasks.obs.childProcesses')} (${childCount})`;

  return (
    <>
      {hasHealthSignals && (
        <div className={styles.healthCard} data-shell-health-strip="true">
          <div className={styles.healthBadgesRow}>
            {stateKey && (
              <span
                className={styles.healthPill}
                data-tone={processStateTone(runtime.processState)}
                data-process-state={runtime.processState}
                title={t('tasks.obs.processState')}
              >
                <span className={styles.healthDot} aria-hidden="true" />
                {t(stateKey)}
              </span>
            )}
            {hasCpu && (
              <span
                className={styles.healthPill}
                data-tone={
                  cpuDeltaMs !== undefined && cpuDeltaMs > 0 ? 'active' : 'idle'
                }
                data-cpu-metric="true"
              >
                {t('tasks.obs.cpuTime')}:{' '}
                {formatCpuDuration(runtime.cpuTimeMs!)}
                {cpuDeltaMs !== undefined && (
                  <>
                    {' · '}
                    {cpuDeltaMs > 0
                      ? t('tasks.obs.cpuActive', {
                          delta: formatDeltaMs(cpuDeltaMs),
                        })
                      : t('tasks.obs.cpuIdle')}
                  </>
                )}
              </span>
            )}
            {showQuietBadge && (
              <span
                className={styles.healthPill}
                data-tone={showQuietWarning ? 'warning' : 'idle'}
                data-quiet-duration="true"
              >
                {t('tasks.obs.quietFor', {
                  duration: formatRuntime(quietMs),
                })}
              </span>
            )}
          </div>
          {children.length > 0 && (
            <div className={styles.section}>
              <div className={styles.sectionLabel}>{childHeader}</div>
              <div className={styles.childProcessList}>
                {children.map((child) => {
                  const safeCommand = sanitizeControlChars(child.command);
                  return (
                    <div
                      key={child.pid}
                      className={styles.childProcessRow}
                      title={safeCommand}
                    >
                      <span className={styles.childPid}>#{child.pid}</span>
                      {child.state && (
                        <span className={styles.childState}>{child.state}</span>
                      )}
                      <span className={styles.childCommand}>{safeCommand}</span>
                    </div>
                  );
                })}
              </div>
            </div>
          )}
          {showQuietWarning && (
            <div
              className={styles.warningBanner}
              role="status"
              data-quiet-warning="true"
            >
              {t('tasks.obs.quietWarning')}
            </div>
          )}
        </div>
      )}
      {hasRedirectNotice && redirectedTarget && (
        <div
          className={styles.infoBanner}
          role="status"
          data-shell-redirected-notice="true"
        >
          {t('tasks.obs.redirectedNotice', { target: redirectedTarget })}
        </div>
      )}
    </>
  );
}
