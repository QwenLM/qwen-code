import { memo, useState } from 'react';
import {
  CheckIcon,
  ChevronDownIcon,
  ChevronUpIcon,
  CopyIcon,
  PencilIcon,
  RotateCcwIcon,
  SquareIcon,
  TerminalIcon,
} from 'lucide-react';
import type { DaemonUserShellStatus } from '../../adapters/messageTypes';
import { useCopiedFlash } from '../../hooks/useCopiedFlash';
import { useI18n } from '../../i18n';
import { TerminalCommand } from '../terminal/TerminalAi';
import { useTranscriptRenderMode } from '../../transcriptRenderMode';
import {
  warnClipboardWriteFailure,
  writeClipboardText,
} from '../../utils/clipboard';
import { formatDuration } from './StatsMessage';
import { RunningRingIcon } from '../ui/running-ring';
import styles from './UserShellMessage.module.css';

export interface UserShellMessageActions {
  clientId?: string;
  onRerunCommand?: (command: string) => void;
  onEditCommand?: (command: string) => void;
  onCancelCommand?: (command?: string, executionId?: string) => void;
  onOpenTerminal?: () => void;
}

interface UserShellMessageProps {
  command: string;
  output: string;
  status?: DaemonUserShellStatus;
  exitCode?: number | null;
  signal?: number | string | null;
  aborted?: boolean;
  timedOut?: boolean;
  truncated?: boolean;
  durationMs?: number;
  cwd?: string;
  originatorClientId?: string;
  executionId?: string;
  error?: string;
  actions?: UserShellMessageActions;
}

const MAX_COLLAPSED_LINES = 12;
const MAX_COLLAPSED_CHARS = 2000;

function resolveStatus(
  status: DaemonUserShellStatus | undefined,
  exitCode: number | null | undefined,
  aborted: boolean | undefined,
  timedOut: boolean | undefined,
): DaemonUserShellStatus {
  if (status) return status;
  if (timedOut) return 'timed_out';
  if (aborted) return 'aborted';
  if (exitCode === 0) return 'completed';
  if (typeof exitCode === 'number' || exitCode === null) return 'failed';
  return 'completed';
}

function splitOutputLines(output: string): string[] {
  if (!output) return [];
  const lines = output.split('\n');
  if (lines.length > 1 && lines[lines.length - 1] === '') lines.pop();
  return lines;
}

function compactCwd(cwd: string): string {
  const normalized = cwd.replace(/[\\/]+$/, '');
  if (!normalized) return cwd;
  const parts = normalized.split(/[\\/]+/);
  if (parts.length <= 2) return normalized;
  return `…/${parts.slice(-2).join('/')}`;
}

export const UserShellMessage = memo(function UserShellMessage({
  command,
  output,
  status,
  exitCode,
  signal,
  aborted,
  timedOut,
  truncated,
  durationMs,
  cwd,
  originatorClientId,
  executionId,
  error,
  actions,
}: UserShellMessageProps) {
  const { t } = useI18n();
  const documentMode = useTranscriptRenderMode() === 'document';
  const [expanded, setExpanded] = useState(false);
  const [copiedCommand, flashCopiedCommand] = useCopiedFlash();
  const [copiedOutput, flashCopiedOutput] = useCopiedFlash();
  const [copyError, setCopyError] = useState<string | null>(null);
  const resolvedStatus = resolveStatus(status, exitCode, aborted, timedOut);
  const isRunning = resolvedStatus === 'running';
  const isFailed = resolvedStatus === 'failed';
  const isWarning =
    resolvedStatus === 'aborted' || resolvedStatus === 'timed_out';
  const outputLines = splitOutputLines(output);
  const isCollapsible =
    outputLines.length > MAX_COLLAPSED_LINES ||
    output.length > MAX_COLLAPSED_CHARS;
  const showFoldToggle = isCollapsible && !documentMode && !isRunning;
  const collapsed = showFoldToggle && !expanded;
  const preview =
    outputLines.length > MAX_COLLAPSED_LINES
      ? outputLines.slice(0, MAX_COLLAPSED_LINES).join('\n')
      : output;
  const displayedOutput = collapsed
    ? preview.slice(0, MAX_COLLAPSED_CHARS)
    : output;
  const canStop =
    isRunning &&
    actions?.onCancelCommand !== undefined &&
    actions.clientId !== undefined &&
    originatorClientId === actions.clientId;
  const detail =
    [
      error,
      signal !== undefined && signal !== null
        ? `${t('shell.result.signal')} ${signal}`
        : undefined,
    ]
      .filter(Boolean)
      .join(' · ') || undefined;
  const copy = (text: string, flash: () => void) => {
    void writeClipboardText(text)
      .then(() => {
        setCopyError(null);
        flash();
      })
      .catch((error: unknown) => {
        warnClipboardWriteFailure(error);
        setCopyError(t('copy.failedFallback'));
      });
  };
  const statusClass = isRunning
    ? styles.statusRunning
    : isFailed
      ? styles.statusError
      : isWarning
        ? styles.statusWarning
        : styles.statusSuccess;
  return (
    <div className={styles.message} data-shell-card-status={resolvedStatus}>
      <div className={styles.header}>
        {isRunning ? (
          <RunningRingIcon
            className={styles.spinner}
            label={t('shell.result.running')}
          />
        ) : (
          <span
            className={`${styles.status} ${statusClass}`}
            aria-hidden="true"
          >
            {resolvedStatus === 'completed' ? '✓' : isFailed ? '✗' : '!'}
          </span>
        )}
        <span className={styles.name}>{t('shell.command')}</span>
        {cwd && (
          <span className={styles.cwd} title={cwd} dir="ltr">
            {compactCwd(cwd)}
          </span>
        )}
        {command && (
          <span className={styles.command} title={command} dir="ltr">
            {command}
          </span>
        )}
        <span className={styles.badges}>
          {isRunning && (
            <span className={`${styles.badge} ${styles.badgeRunning}`}>
              {t('shell.result.running')}
            </span>
          )}
          {resolvedStatus === 'completed' && (
            <span className={styles.srOnly}>{t('shell.result.completed')}</span>
          )}
          {isFailed && typeof exitCode === 'number' && (
            <span className={`${styles.badge} ${styles.badgeError}`}>
              {t('shell.card.exitCode', { code: exitCode })}
            </span>
          )}
          {isFailed && typeof exitCode !== 'number' && (
            <span className={`${styles.badge} ${styles.badgeError}`}>
              {t('shell.card.failed')}
            </span>
          )}
          {resolvedStatus === 'aborted' && (
            <span className={`${styles.badge} ${styles.badgeWarning}`}>
              {t('shell.card.aborted')}
            </span>
          )}
          {resolvedStatus === 'timed_out' && (
            <span className={`${styles.badge} ${styles.badgeWarning}`}>
              {t('shell.card.timedOut')}
            </span>
          )}
          {truncated && (
            <span className={styles.badge}>{t('shell.result.truncated')}</span>
          )}
          {!isRunning && durationMs !== undefined && durationMs >= 0 && (
            <span className={styles.duration}>
              {formatDuration(durationMs)}
            </span>
          )}
        </span>
      </div>
      {output ? (
        <pre className={styles.output} dir="ltr">
          {displayedOutput}
        </pre>
      ) : isRunning ? (
        <div className={styles.placeholder} data-shell-placeholder>
          {t('shell.result.waiting')}
        </div>
      ) : resolvedStatus !== 'completed' ? (
        <div className={styles.placeholder} data-shell-placeholder>
          {t('shell.result.empty')}
        </div>
      ) : null}
      {detail && (
        <div className={styles.detail} dir="auto">
          {detail}
        </div>
      )}
      {copyError && (
        <div className={styles.copyError} role="status">
          {copyError}
        </div>
      )}
      {!documentMode && (isCollapsible || command || output) && (
        <div className={styles.footer}>
          {showFoldToggle && (
            <button
              type="button"
              className={styles.toggleButton}
              aria-expanded={!collapsed}
              onClick={() => setExpanded((value) => !value)}
            >
              {collapsed ? (
                <ChevronDownIcon aria-hidden="true" />
              ) : (
                <ChevronUpIcon aria-hidden="true" />
              )}
              <span>
                {collapsed ? t('shell.card.expand') : t('shell.card.collapse')}
              </span>
            </button>
          )}
          <div className={styles.actions}>
            {command && (
              <button
                type="button"
                className={styles.actionButton}
                title={t('shell.result.copy')}
                onClick={() => copy(command, flashCopiedCommand)}
              >
                {copiedCommand ? (
                  <CheckIcon aria-hidden="true" />
                ) : (
                  <CopyIcon aria-hidden="true" />
                )}
                <span>{t('shell.result.copy')}</span>
              </button>
            )}
            {output && (
              <button
                type="button"
                className={styles.actionButton}
                title={t('shell.card.copyOutput')}
                onClick={() => copy(output, flashCopiedOutput)}
              >
                {copiedOutput ? (
                  <CheckIcon aria-hidden="true" />
                ) : (
                  <CopyIcon aria-hidden="true" />
                )}
                <span>{t('shell.card.copyOutput')}</span>
              </button>
            )}
            {command && actions?.onRerunCommand && (
              <button
                type="button"
                className={styles.actionButton}
                title={t('shell.card.rerun')}
                onClick={() => actions.onRerunCommand?.(command)}
              >
                <RotateCcwIcon aria-hidden="true" />
                <span>{t('shell.card.rerun')}</span>
              </button>
            )}
            {import.meta.env.MODE !== 'transcript' &&
              command &&
              actions?.onOpenTerminal && (
                <TerminalCommand
                  command={command}
                  className={styles.actionButton}
                />
              )}
            {command && actions?.onEditCommand && (
              <button
                type="button"
                className={styles.actionButton}
                title={t('shell.card.edit')}
                onClick={() => actions.onEditCommand?.(command)}
              >
                <PencilIcon aria-hidden="true" />
                <span>{t('shell.card.edit')}</span>
              </button>
            )}
            {canStop && (
              <button
                type="button"
                className={`${styles.actionButton} ${styles.stopButton}`}
                title={t('shell.card.stop')}
                onClick={() =>
                  executionId !== undefined
                    ? actions.onCancelCommand?.(command, executionId)
                    : actions.onCancelCommand?.(command)
                }
              >
                <SquareIcon aria-hidden="true" />
                <span>{t('shell.card.stop')}</span>
              </button>
            )}
            {(isFailed || resolvedStatus === 'timed_out') &&
              actions?.onOpenTerminal && (
                <button
                  type="button"
                  className={styles.actionButton}
                  title={t('shell.card.openTerminal')}
                  onClick={actions.onOpenTerminal}
                >
                  <TerminalIcon aria-hidden="true" />
                  <span>{t('shell.card.openTerminal')}</span>
                </button>
              )}
          </div>
        </div>
      )}
    </div>
  );
});
