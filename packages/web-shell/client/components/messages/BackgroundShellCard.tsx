/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useEffect, useMemo, useRef, useState } from 'react';
import { ArrowUpRightIcon, TerminalIcon } from 'lucide-react';
import type { ACPToolCall } from '../../adapters/types';
import { backgroundShellTaskId } from '../../adapters/toolClassification';
import {
  openShellDetailsOnce,
  useShellDetails,
} from '../../shellDetailsContext';
import { useSharedNow } from '../../hooks/useSharedNow';
import { formatRuntime } from '../../utils/formatRuntime';
import { formatShellTaskSummary } from '../composer/composerTaskHelpers';
import { extractText } from './toolFormatting';
import { useI18n } from '../../i18n';
import styles from './BackgroundShellCard.module.css';

export interface BackgroundShellMeta {
  taskId: string;
  pid?: string;
  outputFile?: string;
  summary: string;
  command: string;
  remainingOutput: string;
}

const PID_LINE_RE = /^(?:pid|PID):\s*(\d+)\s*$/m;
const PID_INLINE_RE = /\b(?:PID:\s*|pid\s+)(\d+)\b/i;
const OUTPUT_FILE_RE =
  /^(?:output file|Output snapshot at promote time saved to):\s*(.+?)\s*$/im;
const CLI_BOILERPLATE_LINE_RE =
  /^(?:To inspect:|Status file(?:\s*\([^)]*\))?:|To check status without reading|To stop the now-background process:|Process has already exited;\s*no\s+`?task_stop`?\s+needed|Background shell started\.?$)/i;
const CLI_TUI_HINT_FRAGMENT_RE =
  /Background tasks dialog|focus the footer Background tasks pill|↓ \+ Enter on the footer pill/i;
const STRUCTURED_FIELD_LINE_RE =
  /^(?:id|pid|output file|Output snapshot at promote time saved to):\s*/i;

export function parseBackgroundShellMeta(
  tool: ACPToolCall,
): BackgroundShellMeta | undefined {
  const taskId = backgroundShellTaskId(tool);
  if (!taskId) return undefined;

  const rawText =
    typeof tool.rawOutput === 'string'
      ? tool.rawOutput
      : extractText(tool) || '';
  const pidMatch = PID_LINE_RE.exec(rawText) ?? PID_INLINE_RE.exec(rawText);
  const outputFileMatch = OUTPUT_FILE_RE.exec(rawText);

  const remainingLines = rawText
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => {
      if (!line) return false;
      if (CLI_BOILERPLATE_LINE_RE.test(line)) return false;
      if (CLI_TUI_HINT_FRAGMENT_RE.test(line)) return false;
      if (STRUCTURED_FIELD_LINE_RE.test(line)) return false;
      return true;
    });

  const command =
    typeof tool.args?.command === 'string' ? tool.args.command : '';
  const description =
    typeof tool.args?.description === 'string' ? tool.args.description : '';

  return {
    taskId,
    pid: pidMatch?.[1],
    outputFile: outputFileMatch?.[1],
    summary: formatShellTaskSummary(command, description) || taskId,
    command: command.trim(),
    remainingOutput: remainingLines.join('\n'),
  };
}

export function BackgroundShellSummaryBadge({
  tool,
  documentMode = false,
}: {
  tool: ACPToolCall;
  documentMode?: boolean;
}) {
  const { t } = useI18n();
  const shellDetails = useShellDetails();
  const taskId = backgroundShellTaskId(tool);
  const liveTask =
    !documentMode && taskId ? shellDetails?.getTask(taskId) : undefined;
  const isRunning = liveTask?.status === 'running';
  const now = useSharedNow(isRunning);

  if (!taskId) return null;

  if (documentMode || !liveTask) {
    return (
      <span
        className={`${styles.summaryBadge} ${styles.statusNeutral}`}
        data-testid="bg-shell-summary-badge"
        data-bg-shell-status="unknown"
      >
        {documentMode
          ? `${t('tasks.kind.shell')} · ${taskId}`
          : t('bgStatus.shellCard.fallback', { id: taskId })}
      </span>
    );
  }

  const runtime =
    isRunning && liveTask.startTime !== undefined
      ? formatRuntime(
          Math.max(liveTask.runtimeMs ?? 0, now - liveTask.startTime),
        )
      : liveTask.runtimeMs > 0
        ? formatRuntime(liveTask.runtimeMs)
        : '';

  const statusTone =
    liveTask.status === 'running'
      ? styles.statusRunning
      : liveTask.status === 'completed'
        ? styles.statusCompleted
        : liveTask.status === 'failed'
          ? styles.statusFailed
          : styles.statusCancelled;

  const statusText =
    liveTask.status === 'running'
      ? [t('tasks.running'), runtime].filter(Boolean).join(' · ')
      : liveTask.status === 'completed'
        ? [
            t('tasks.completed'),
            liveTask.exitCode !== undefined
              ? t('tasks.detail.exit', { exitCode: liveTask.exitCode })
              : '',
          ]
            .filter(Boolean)
            .join(' · ')
        : liveTask.status === 'failed'
          ? [
              t('tasks.failed'),
              liveTask.exitCode !== undefined
                ? t('tasks.detail.exit', { exitCode: liveTask.exitCode })
                : '',
            ]
              .filter(Boolean)
              .join(' · ')
          : t('tasks.cancelled');

  return (
    <span
      className={`${styles.summaryBadge} ${statusTone}`}
      data-testid="bg-shell-summary-badge"
      data-bg-shell-status={liveTask.status}
    >
      {isRunning && <span className={styles.runningDot} aria-hidden="true" />}
      {statusText}
    </span>
  );
}

export function BackgroundShellCard({
  tool,
  documentMode = false,
}: {
  tool: ACPToolCall;
  documentMode?: boolean;
}) {
  const { t } = useI18n();
  const shellDetails = useShellDetails();
  const meta = useMemo(() => parseBackgroundShellMeta(tool), [tool]);
  const liveTask =
    !documentMode && meta ? shellDetails?.getTask(meta.taskId) : undefined;
  const isRunning = liveTask?.status === 'running';
  const now = useSharedNow(isRunning);
  const requestRef = useRef<object | null>(null);
  const mountedRef = useRef(true);
  const [opening, setOpening] = useState(false);
  const [unavailable, setUnavailable] = useState(false);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      requestRef.current = null;
    };
  }, []);

  useEffect(() => {
    requestRef.current = null;
    setOpening(false);
    setUnavailable(false);
  }, [meta?.taskId, liveTask?.status]);

  if (!meta) return null;

  const pid = liveTask?.pid !== undefined ? String(liveTask.pid) : meta.pid;
  const outputFile = liveTask?.outputFile ?? meta.outputFile;

  if (documentMode) {
    return (
      <div
        className={styles.documentSummary}
        data-testid="bg-shell-card"
        data-bg-shell-mode="document"
      >
        <div>
          {t('tasks.kind.shell')} · {meta.taskId}
          {pid ? ` · ${t('tasks.detail.pid')} ${pid}` : ''}
        </div>
        {outputFile && (
          <div className={styles.documentPath}>
            {t('tasks.detail.outputFile')}: {outputFile}
          </div>
        )}
      </div>
    );
  }

  const runtime = liveTask
    ? isRunning && liveTask.startTime !== undefined
      ? formatRuntime(
          Math.max(liveTask.runtimeMs ?? 0, now - liveTask.startTime),
        )
      : liveTask.runtimeMs > 0
        ? formatRuntime(liveTask.runtimeMs)
        : ''
    : '';

  const statusTone = !liveTask
    ? styles.statusNeutral
    : liveTask.status === 'running'
      ? styles.statusRunning
      : liveTask.status === 'completed'
        ? styles.statusCompleted
        : liveTask.status === 'failed'
          ? styles.statusFailed
          : styles.statusCancelled;

  const statusLabel = !liveTask
    ? t('bgStatus.shellCard.fallback', { id: meta.taskId })
    : liveTask.status === 'running'
      ? [t('tasks.running'), runtime].filter(Boolean).join(' · ')
      : liveTask.status === 'completed'
        ? [
            t('tasks.completed'),
            liveTask.exitCode !== undefined
              ? t('tasks.detail.exit', { exitCode: liveTask.exitCode })
              : '',
            runtime,
          ]
            .filter(Boolean)
            .join(' · ')
        : liveTask.status === 'failed'
          ? [
              t('tasks.failed'),
              liveTask.exitCode !== undefined
                ? t('tasks.detail.exit', { exitCode: liveTask.exitCode })
                : '',
              runtime,
            ]
              .filter(Boolean)
              .join(' · ')
          : [t('tasks.cancelled'), runtime].filter(Boolean).join(' · ');

  const handleOpen = () => {
    if (!shellDetails || opening) return;
    setOpening(true);
    setUnavailable(false);
    openShellDetailsOnce(
      requestRef,
      async () => {
        try {
          return await shellDetails.onOpen({ taskId: meta.taskId, tool });
        } finally {
          if (mountedRef.current) setOpening(false);
        }
      },
      () => {
        if (!mountedRef.current) return;
        setOpening(false);
        setUnavailable(true);
      },
    );
  };

  return (
    <div
      className={styles.card}
      data-testid="bg-shell-card"
      data-bg-shell-id={meta.taskId}
      data-bg-shell-status={liveTask?.status ?? 'unknown'}
    >
      <div className={styles.header}>
        <div className={styles.titleBlock}>
          <TerminalIcon size={14} className={styles.icon} aria-hidden="true" />
          <span
            className={styles.summary}
            title={meta.command || meta.summary}
            dir="auto"
          >
            {meta.summary}
          </span>
        </div>
        <span
          className={`${styles.badge} ${statusTone}`}
          data-testid="bg-shell-status-badge"
        >
          {isRunning && (
            <span className={styles.runningDot} aria-hidden="true" />
          )}
          {statusLabel}
        </span>
      </div>

      <div className={styles.metaRow}>
        <span className={styles.metaItem}>
          <span className={styles.metaKey}>
            {t('bgStatus.shellCard.idLabel')}
          </span>
          <code className={styles.metaCode}>{meta.taskId}</code>
        </span>
        {pid && (
          <span className={styles.metaItem}>
            <span className={styles.metaKey}>{t('tasks.detail.pid')}</span>
            <code className={styles.metaCode}>{pid}</code>
          </span>
        )}
        {outputFile && (
          <span
            className={`${styles.metaItem} ${styles.metaFile}`}
            title={outputFile}
          >
            <span className={styles.metaKey}>
              {t('tasks.detail.outputFile')}
            </span>
            <code className={styles.metaCode}>{outputFile}</code>
          </span>
        )}
      </div>

      {meta.remainingOutput && (
        <pre className={styles.note} dir="auto">
          {meta.remainingOutput}
        </pre>
      )}

      {shellDetails && (
        <div className={styles.actions}>
          <button
            type="button"
            className={styles.openButton}
            data-testid="bg-shell-open-details"
            disabled={opening}
            onClick={handleOpen}
          >
            <span>
              {opening
                ? t('bgStatus.shellCard.opening')
                : t('bgStatus.shellCard.openDetails')}
            </span>
            <ArrowUpRightIcon size={13} aria-hidden="true" />
          </button>
          {unavailable && (
            <span
              className={styles.unavailableHint}
              role="status"
              data-testid="bg-shell-unavailable"
            >
              {t('bgStatus.shellCard.unavailable')}
            </span>
          )}
        </div>
      )}
    </div>
  );
}
