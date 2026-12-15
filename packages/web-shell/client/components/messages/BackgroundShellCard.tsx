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
import { sanitizeControlChars } from './toolFormatting';
import { parseBackgroundShellMeta } from './backgroundShellMeta';
import { useI18n } from '../../i18n';
import { useTranscriptRenderMode } from '../../transcriptRenderMode';
import styles from './BackgroundShellCard.module.css';

const OUTPUT_BANNER_RE =
  /^Background shell(?:\s+\S+)?\s+started(?:\s+\(pid\s+\d+\))?\.$/i;
const OUTPUT_PROMOTED_RE = /^Promoted to background:\s+bg_[\w-]+$/i;
const OUTPUT_CLI_NOISE_PATTERNS: readonly RegExp[] = [
  /^To inspect:\s+`?\/tasks`?\s.*\b(?:directly|captured output)\.$/i,
  /^To check whether this process is still running,\s+Read the status file\b.*\(for live output, re-run with e\.g\. `python -u` or `stdbuf -oL`\)\.$/i,
  /^To stop the now-background process:\s+`task_stop\(.*\)`\.$/i,
  /^Status:\s+(?:running|completed|failed|settled)\.\s+PID:\s+(?:\d+|\(unknown\))\.$/i,
  /^Process has already exited\.?$/,
  /^Process has already exited; no `task_stop` needed \(the entry is observable in `\/tasks` for inspection\)\.$/,
  /^Background tasks (?:dialog|pill)$/i,
  /^↓ \+$/,
];
const OUTPUT_ID_RE = /^id:\s*(\S+)\s*$/;
const OUTPUT_PID_RE = /^pid:\s*(\d+)\s*$/;
const OUTPUT_FILE_RE =
  /^(?:output file|Output snapshot at promote time saved to):\s*(.+)$/i;
const OUTPUT_STATUS_FILE_RE = /^status file:\s*(.+)$/i;

const isCliNoiseLine = (line: string): boolean =>
  OUTPUT_CLI_NOISE_PATTERNS.some((pattern) => pattern.test(line));

const isEnvelopeLine = (line: string): boolean =>
  OUTPUT_BANNER_RE.test(line) ||
  OUTPUT_PROMOTED_RE.test(line) ||
  isCliNoiseLine(line) ||
  Boolean(OUTPUT_ID_RE.exec(line)) ||
  OUTPUT_PID_RE.test(line) ||
  OUTPUT_FILE_RE.test(line) ||
  OUTPUT_STATUS_FILE_RE.test(line);

export function filterBackgroundShellOutput(
  rawOutput: string,
  taskId: string,
): string {
  const rawLines = rawOutput.split(/\r?\n/);
  const trimmedLines = rawLines.map((line) => line.trim());
  const nonEmptyLines = trimmedLines.filter(Boolean);
  const allEnvelope =
    nonEmptyLines.length > 0 && nonEmptyLines.every(isEnvelopeLine);
  const remaining: string[] = [];
  for (let i = 0; i < rawLines.length; i += 1) {
    const rawLine = rawLines[i]!;
    const line = trimmedLines[i]!;
    if (!line) {
      if (!allEnvelope) remaining.push(rawLine);
      continue;
    }
    if (
      OUTPUT_BANNER_RE.test(line) ||
      OUTPUT_PROMOTED_RE.test(line) ||
      isCliNoiseLine(line)
    ) {
      continue;
    }
    if (allEnvelope) {
      const idMatch = OUTPUT_ID_RE.exec(line);
      if (idMatch) {
        if (idMatch[1] !== taskId) remaining.push(rawLine);
        continue;
      }
      if (
        OUTPUT_PID_RE.test(line) ||
        OUTPUT_FILE_RE.test(line) ||
        OUTPUT_STATUS_FILE_RE.test(line)
      ) {
        continue;
      }
    }
    remaining.push(rawLine);
  }
  return remaining.join('\n');
}

export function BackgroundShellSummaryBadge({
  tool,
  documentMode,
}: {
  tool: ACPToolCall;
  documentMode?: boolean;
}) {
  const { t } = useI18n();
  const renderModeDocument = useTranscriptRenderMode() === 'document';
  const isDocumentMode = documentMode ?? renderModeDocument;
  const shellDetails = useShellDetails();
  const taskId = backgroundShellTaskId(tool);
  const liveTask =
    !isDocumentMode && taskId ? shellDetails?.getTask(taskId) : undefined;
  const isRunning = liveTask?.status === 'running';
  const now = useSharedNow(isRunning);

  if (!taskId) return null;

  if (isDocumentMode || !liveTask) {
    return (
      <span
        className={`${styles.summaryBadge} ${styles.statusNeutral}`}
        data-testid="bg-shell-summary-badge"
        data-bg-shell-status="unknown"
      >
        {isDocumentMode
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
  documentMode,
}: {
  tool: ACPToolCall;
  documentMode?: boolean;
}) {
  const { t } = useI18n();
  const renderModeDocument = useTranscriptRenderMode() === 'document';
  const isDocumentMode = documentMode ?? renderModeDocument;
  const shellDetails = useShellDetails();
  const meta = useMemo(() => parseBackgroundShellMeta(tool), [tool]);
  const command =
    typeof tool.args?.command === 'string' ? tool.args.command.trim() : '';
  const description =
    typeof tool.args?.description === 'string'
      ? tool.args.description.trim()
      : '';
  const summary = useMemo(
    () =>
      meta
        ? sanitizeControlChars(
            formatShellTaskSummary(command, description) || meta.taskId,
          )
        : '',
    [command, description, meta],
  );
  const remainingOutput = useMemo(
    () =>
      meta
        ? filterBackgroundShellOutput(
            typeof tool.rawOutput === 'string' ? tool.rawOutput : '',
            meta.taskId,
          )
        : '',
    [meta, tool.rawOutput],
  );
  const liveTask =
    !isDocumentMode && meta ? shellDetails?.getTask(meta.taskId) : undefined;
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
  const safeOutputFile = outputFile ? sanitizeControlChars(outputFile) : '';

  if (isDocumentMode) {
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
        {safeOutputFile && (
          <div className={styles.documentPath}>
            {t('tasks.detail.outputFile')}: {safeOutputFile}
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
    let token: object | null = null;
    openShellDetailsOnce(
      requestRef,
      async () => {
        token = requestRef.current;
        try {
          return await shellDetails.onOpen({ taskId: meta.taskId });
        } finally {
          if (mountedRef.current && requestRef.current === token) {
            setOpening(false);
          }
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
            title={sanitizeControlChars(command || summary)}
            dir="auto"
          >
            {summary}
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
        {safeOutputFile && (
          <span
            className={`${styles.metaItem} ${styles.metaFile}`}
            title={safeOutputFile}
          >
            <span className={styles.metaKey}>
              {t('tasks.detail.outputFile')}
            </span>
            <code className={styles.metaCode}>{safeOutputFile}</code>
          </span>
        )}
      </div>

      {remainingOutput && (
        <pre className={styles.note} dir="auto">
          {sanitizeControlChars(remainingOutput)}
        </pre>
      )}

      {shellDetails && shellDetails.canOpen !== false && (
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
