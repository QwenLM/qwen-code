import {
  isShellResultDisplay,
  type ShellResultDisplay,
} from '../../../utils/shell-result-display';
import { useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  CheckIcon,
  CircleCheckIcon,
  CircleXIcon,
  CopyIcon,
  LoaderCircleIcon,
} from 'lucide-react';
import type { ACPToolCall } from '../../../adapters/types';
import { useSharedNow } from '../../../hooks/useSharedNow';
import { parseShellLiveOutput } from './shellLiveOutput';
import { formatElapsed } from './toolDisplay';
import { useCopiedFlash } from '../../../hooks/useCopiedFlash';
import { useI18n } from '../../../i18n';
import { useTranscriptRenderMode } from '../../../transcriptRenderMode';
import { hasAnsi, parseAnsi } from '../../../utils/ansi';
import { writeClipboardText } from '../../../utils/clipboard';
import { Button } from '../../ui/button';
import {
  extractText,
  hasRecordedOutput,
  getToolDescription,
  isActiveToolStatus,
  localizeToolDisplayName,
  sanitizeControlChars,
} from '../toolFormatting';
import styles from './ToolChrome.module.css';

export function ShellHeading({
  tool,
  result,
}: {
  tool: ACPToolCall;
  result: ShellResultDisplay | null;
}) {
  const { t } = useI18n();
  const documentMode = useTranscriptRenderMode() === 'document';
  const active = isActiveToolStatus(tool.status);
  const now = useSharedNow(active && !documentMode);
  const elapsed = active
    ? formatElapsed(tool.startTime, now)
    : tool.endTime !== undefined
      ? formatElapsed(tool.startTime, tool.endTime)
      : '';
  const failed =
    tool.status === 'failed' ||
    result?.outcome === 'failed' ||
    result?.outcome === 'timed_out' ||
    !!result?.error ||
    !!result?.signal;
  const cancelled = tool.wasCancelled || result?.outcome === 'cancelled';
  const StatusIcon = cancelled
    ? null
    : active
      ? LoaderCircleIcon
      : failed
        ? CircleXIcon
        : result?.exitCode === 0
          ? CircleCheckIcon
          : null;
  const status = cancelled
    ? t('shell.result.cancelled')
    : result?.outcome === 'timed_out'
      ? t('shell.result.timedOut')
      : active
        ? t(
            tool.status === 'pending'
              ? 'shell.result.pending'
              : 'shell.result.running',
          )
        : failed && result?.exitCode != null && result.exitCode !== 0
          ? t('shell.result.exited', { code: result.exitCode })
          : failed
            ? t('tool.status.failed')
            : t(
                result?.exitCode === 0
                  ? 'shell.result.success'
                  : 'shell.result.completed',
              );
  return (
    <div className={styles.expandedCardHeader}>
      <div className={styles.shellHeading}>
        <span className={styles.expandedCardTitle}>
          {localizeToolDisplayName(tool.toolName, t)}
        </span>
        <span
          className={`${styles.shellStatus} ${failed ? styles.shellFailure : ''}`}
        >
          {StatusIcon && (
            <StatusIcon
              className={
                active ? 'animate-spin motion-reduce:animate-none' : undefined
              }
              size={14}
              strokeWidth={1.5}
              aria-hidden="true"
            />
          )}
          {status}
          {elapsed && <span>{elapsed}</span>}
        </span>
      </div>
    </div>
  );
}

export function ShellToolOutput({ tool }: { tool: ACPToolCall }) {
  const { t } = useI18n();
  const documentMode = useTranscriptRenderMode() === 'document';
  const [copied, flashCopied] = useCopiedFlash();
  const [outputCopied, flashOutputCopied] = useCopiedFlash();
  const [copyFailed, setCopyFailed] = useState(false);
  const copy = (value: string, flash: () => void) => {
    setCopyFailed(false);
    void writeClipboardText(value)
      .then(flash)
      .catch(() => setCopyFailed(true));
  };
  const raw = tool.rawOutput;
  const text =
    typeof raw === 'string'
      ? raw
      : raw &&
          typeof raw === 'object' &&
          'type' in raw &&
          raw.type === 'shell_result' &&
          !isShellResultDisplay(raw)
        ? 'text' in raw && typeof raw.text === 'string'
          ? raw.text
          : JSON.stringify(raw, null, 2)
        : extractText(tool) || '';
  const active = isActiveToolStatus(tool.status);
  const result =
    !active && isShellResultDisplay(tool.rawOutput) ? tool.rawOutput : null;
  const live = useMemo(
    () => (active && !text ? parseShellLiveOutput(tool.rawOutput) : null),
    [active, text, tool.rawOutput],
  );
  const segments = useMemo(() => {
    if (live) return live.segments;
    const output =
      result?.output ??
      (text ||
        (active && tool.rawOutput !== null && typeof tool.rawOutput === 'object'
          ? JSON.stringify(tool.rawOutput, null, 2)
          : ''));
    return hasAnsi(output)
      ? parseAnsi(output).map((seg) => ({
          text: seg.text,
          style: {
            color: seg.color,
            fontWeight: seg.bold ? 'bold' : undefined,
            opacity: seg.dim ? 0.6 : undefined,
          },
        }))
      : [{ text: output }];
  }, [live, result, text, active, tool.rawOutput]);
  const output = segments?.map((seg) => seg.text).join('') ?? '';
  const emptyOutput = t(
    hasRecordedOutput(tool) ? 'shell.result.empty' : 'shell.result.unavailable',
  );
  const outputRef = useRef<HTMLPreElement>(null);
  const following = useRef(true);
  useLayoutEffect(() => {
    if (active && !documentMode && following.current && outputRef.current) {
      outputRef.current.scrollTop = outputRef.current.scrollHeight;
    }
  }, [output, documentMode, active]);
  const command =
    typeof tool.args?.command === 'string' ? tool.args.command : '';
  const legacyOutputRepeatsCommand =
    !active &&
    !result &&
    command !== '' &&
    output.startsWith(`Command: ${command}`);
  const showTimeout =
    !!command &&
    !tool.args?.is_background &&
    !tool.args?.run_in_background &&
    tool.executionMode !== 'background';
  const timeout =
    typeof tool.args?.timeout === 'number' && Number.isFinite(tool.args.timeout)
      ? tool.args.timeout
      : live?.timeoutMs;
  const cancelled = tool.wasCancelled || result?.outcome === 'cancelled';

  if (documentMode && !result) {
    return (
      <div className={styles.expandedCard}>
        <div className={styles.expandedCardHeader}>
          <span className={styles.expandedCardTitle}>
            {localizeToolDisplayName(tool.toolName, t)}
          </span>
        </div>
        <div className={styles.expandedCardBody}>
          <pre
            className={styles.expandedOutput}
            dir={output ? 'ltr' : undefined}
          >
            {output ? sanitizeControlChars(output) : emptyOutput}
          </pre>
        </div>
      </div>
    );
  }

  return (
    <div className={styles.expandedCard} data-shell-command-card>
      <ShellHeading tool={tool} result={result} />
      <div className={`${styles.expandedCardBody} ${styles.shellBody}`}>
        {!command && getToolDescription(tool) && (
          <div className={styles.expandedCardDetail}>
            {getToolDescription(tool)}
          </div>
        )}
        {legacyOutputRepeatsCommand && !documentMode && (
          <Button
            type="button"
            variant="ghost"
            onClick={() => copy(command, flashCopied)}
          >
            {copied ? (
              <CheckIcon aria-hidden="true" />
            ) : (
              <CopyIcon aria-hidden="true" />
            )}
            {t('shell.result.copy')}
          </Button>
        )}
        {command && !legacyOutputRepeatsCommand && (
          <div className={styles.shellSection}>
            <details open>
              <summary>{t('shell.result.command')}</summary>
              <pre
                className={`${styles.expandedOutput} ${styles.shellOutput}`}
                dir="ltr"
              >
                {sanitizeControlChars(command)}
              </pre>
            </details>
            {!documentMode && (
              <Button
                type="button"
                variant="ghost"
                size="icon-xs"
                aria-label={t('shell.result.copy')}
                title={t('shell.result.copy')}
                onClick={() => copy(command, flashCopied)}
              >
                {copied ? (
                  <CheckIcon aria-hidden="true" />
                ) : (
                  <CopyIcon aria-hidden="true" />
                )}
              </Button>
            )}
          </div>
        )}
        {copyFailed && (
          <div role="status" className={styles.shellFailure}>
            {t('copy.failedFallback')}
          </div>
        )}
        <div className={styles.shellSection}>
          <details className={styles.shellDetails} open>
            <summary>{t('shell.result.output')}</summary>
            <pre
              ref={outputRef}
              onScroll={(event) => {
                const el = event.currentTarget;
                following.current =
                  el.scrollHeight - el.scrollTop - el.clientHeight < 24;
              }}
              className={`${styles.expandedOutput} ${styles.shellOutput}`}
              dir={output ? 'ltr' : undefined}
            >
              {output
                ? segments?.map((seg, i) => (
                    <span key={i} style={seg.style}>
                      {sanitizeControlChars(seg.text)}
                    </span>
                  ))
                : active
                  ? t('shell.result.waiting')
                  : emptyOutput}
            </pre>
          </details>
          {!documentMode && (
            <Button
              type="button"
              variant="ghost"
              size="icon-xs"
              title={t('quickActions.copy')}
              aria-label={t('quickActions.copy')}
              disabled={!output}
              onClick={() =>
                copy(
                  segments ? segments.map((seg) => seg.text).join('') : output,
                  flashOutputCopied,
                )
              }
            >
              {outputCopied ? (
                <CheckIcon aria-hidden="true" />
              ) : (
                <CopyIcon aria-hidden="true" />
              )}
            </Button>
          )}
        </div>
        {result && result.notices.length > 0 && (
          <details className={styles.shellDetails} open>
            <summary>{t('shell.result.notices')}</summary>
            <pre
              className={`${styles.expandedOutput} ${styles.shellOutput}`}
              dir="ltr"
            >
              {sanitizeControlChars(result.notices.join('\n\n'))}
            </pre>
          </details>
        )}
        {result?.truncated && (
          <div className={styles.expandedCardDetail}>
            {t('shell.result.truncated')}
          </div>
        )}
        {result?.error && (
          <pre className={styles.shellFailure} dir="ltr">
            {sanitizeControlChars(result.error)}
          </pre>
        )}
        {!!result?.signal && (
          <div className={styles.shellFailure}>
            {t('shell.result.signal')}: {result.signal}
          </div>
        )}
        {(result ||
          showTimeout ||
          live?.totalLines !== undefined ||
          live?.totalBytes !== undefined) && (
          <details className={styles.shellDetails} open={documentMode}>
            <summary>{t('shell.result.details')}</summary>
            <dl>
              {live?.totalLines !== undefined && (
                <>
                  <dt>{t('shell.result.lines')}</dt>
                  <dd>{live.totalLines}</dd>
                </>
              )}
              {live?.totalBytes !== undefined && (
                <>
                  <dt>{t('shell.result.bytes')}</dt>
                  <dd>{live.totalBytes}</dd>
                </>
              )}

              {showTimeout && (
                <>
                  <dt>{t('shell.result.timeout')}</dt>
                  <dd>
                    {timeout !== undefined
                      ? t('shell.result.timeoutMs', { milliseconds: timeout })
                      : t('shell.result.defaultTimeout')}
                  </dd>
                </>
              )}
              {result && (
                <>
                  <dt>{t('shell.result.directory')}</dt>
                  <dd dir="ltr">{sanitizeControlChars(result.directory)}</dd>
                </>
              )}
              {result?.exitCode != null &&
                !cancelled &&
                result.outcome !== 'timed_out' &&
                !result.signal && (
                  <>
                    <dt>{t('shell.result.exitCode')}</dt>
                    <dd>{result.exitCode}</dd>
                  </>
                )}
              {result && result.outputFiles.length > 0 && (
                <>
                  <dt>{t('shell.result.outputFiles')}</dt>
                  <dd dir="ltr">
                    {sanitizeControlChars(result.outputFiles.join('\n'))}
                  </dd>
                </>
              )}
              {result?.pid && (
                <>
                  <dt>PGID</dt>
                  <dd>{result.pid}</dd>
                </>
              )}
            </dl>
          </details>
        )}
      </div>
    </div>
  );
}
