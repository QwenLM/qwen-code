/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useEffect, useRef, useState } from 'react';
import {
  CheckIcon,
  CircleAlertIcon,
  CopyIcon,
  ExternalLinkIcon,
} from 'lucide-react';
import { writeClipboardText } from '../../utils/clipboard';
import { formatDuration } from '../messages/StatsMessage';
import { sanitizeSafeTraceUrl } from './managed-component-timings-client';
import { useManagedComponentTimingsText } from './managed-component-timings-messages';
import type { ManagedComponentTurnTrace } from './managed-component-timings-types';
import styles from './ManagedComponentTimingsSection.module.css';

const COPY_FEEDBACK_MS = 2_000;

export interface ManagedTurnTraceListProps {
  turns: readonly ManagedComponentTurnTrace[];
  /** Custom heading text; pass null to omit the heading when embedded under a parent heading. */
  title?: string | null;
  /** Tighter cell padding for compact containers such as ManagedDiagnosticsPanel. */
  compact?: boolean;
  /** Optional clipboard writer override; defaults to writeClipboardText. */
  copyText?: (text: string) => Promise<void>;
  className?: string;
}

export function formatComponentTimingMs(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0 || ms > Number.MAX_SAFE_INTEGER) {
    return '0ms';
  }
  if (ms < 1) return `${ms.toFixed(1)}ms`;
  if (ms < 999.5) return `${Math.round(ms)}ms`;
  return formatDuration(Math.max(ms, 1000));
}

function statusTone(status: string): 'ok' | 'running' | 'error' | 'neutral' {
  const normalized = status.trim().toLowerCase();
  if (
    normalized === 'completed' ||
    normalized === 'ok' ||
    normalized === 'success'
  ) {
    return 'ok';
  }
  if (
    normalized === 'running' ||
    normalized === 'pending' ||
    normalized === 'queued'
  ) {
    return 'running';
  }
  if (
    normalized === 'failed' ||
    normalized === 'error' ||
    normalized === 'timeout'
  ) {
    return 'error';
  }
  return 'neutral';
}

function formatTurnDuration(
  turn: ManagedComponentTurnTrace,
  inProgressText: string,
): string {
  if (
    typeof turn.createdAt === 'number' &&
    Number.isFinite(turn.createdAt) &&
    turn.createdAt > 0 &&
    typeof turn.completedAt === 'number' &&
    Number.isFinite(turn.completedAt) &&
    turn.completedAt >= turn.createdAt
  ) {
    return formatComponentTimingMs(turn.completedAt - turn.createdAt);
  }
  if (turn.completedAt === null && statusTone(turn.status) === 'running') {
    return inProgressText;
  }
  return '—';
}

export function ManagedTurnTraceList({
  turns,
  title,
  compact = false,
  copyText = writeClipboardText,
  className,
}: ManagedTurnTraceListProps) {
  const { t, statusLabel } = useManagedComponentTimingsText();
  const [copyState, setCopyState] = useState<{
    rowKey: string;
    status: 'copied' | 'failed';
  } | null>(null);
  const copyTokenRef = useRef(0);
  const clearTimerRef = useRef<number | undefined>(undefined);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (clearTimerRef.current !== undefined) {
        window.clearTimeout(clearTimerRef.current);
        clearTimerRef.current = undefined;
      }
    };
  }, []);

  const handleCopy = async (rowKey: string, traceId: string) => {
    const token = ++copyTokenRef.current;
    if (clearTimerRef.current !== undefined) {
      window.clearTimeout(clearTimerRef.current);
      clearTimerRef.current = undefined;
    }
    setCopyState(null);
    try {
      await copyText(traceId);
      if (!mountedRef.current || copyTokenRef.current !== token) return;
      setCopyState({ rowKey, status: 'copied' });
    } catch {
      if (!mountedRef.current || copyTokenRef.current !== token) return;
      setCopyState({ rowKey, status: 'failed' });
    }
    clearTimerRef.current = window.setTimeout(() => {
      if (mountedRef.current && copyTokenRef.current === token) {
        setCopyState(null);
      }
    }, COPY_FEEDBACK_MS);
  };

  const heading = title === undefined ? t('recentTurnsHeading') : title;
  const rootClassName = [
    styles.block,
    compact ? styles.compact : '',
    className ?? '',
  ]
    .filter(Boolean)
    .join(' ');

  return (
    <section
      className={rootClassName}
      data-testid="managed-turn-trace-list"
      aria-label={heading ?? t('recentTurnsHeading')}
    >
      {heading !== null && <h4 className={styles.blockHeading}>{heading}</h4>}
      {turns.length === 0 ? (
        <p className={styles.statusMessage}>{t('emptyTurns')}</p>
      ) : (
        <>
          <div className={styles.tableScroll}>
            <table className={styles.table}>
              <thead>
                <tr>
                  <th scope="col">{t('colTurn')}</th>
                  <th scope="col">{t('colStatus')}</th>
                  <th scope="col" className={styles.numCell}>
                    {t('colDuration')}
                  </th>
                  <th scope="col">{t('colTraceId')}</th>
                </tr>
              </thead>
              <tbody>
                {turns.map((turn, index) => {
                  const rowKey = `${turn.turnId}:${index}`;
                  const traceId =
                    typeof turn.traceId === 'string' &&
                    turn.traceId.trim().length > 0
                      ? turn.traceId.trim()
                      : null;
                  const safeUrl = sanitizeSafeTraceUrl(turn.traceUrl);
                  const rowCopyState =
                    copyState?.rowKey === rowKey ? copyState.status : undefined;
                  const tone = statusTone(turn.status);
                  return (
                    <tr
                      key={rowKey}
                      data-testid={`turn-trace-row-${turn.turnId}`}
                    >
                      <td className={styles.mono} title={turn.turnId}>
                        {turn.turnId}
                      </td>
                      <td>
                        <span className={styles.outcomeBadge} data-tone={tone}>
                          {statusLabel(turn.status)}
                        </span>
                      </td>
                      <td className={styles.numCell}>
                        {formatTurnDuration(turn, t('inProgress'))}
                      </td>
                      <td>
                        {traceId || safeUrl ? (
                          <div className={styles.traceCell}>
                            {traceId && (
                              <>
                                <code
                                  className={styles.traceIdCode}
                                  title={traceId}
                                >
                                  {traceId}
                                </code>
                                <button
                                  type="button"
                                  className={styles.iconAction}
                                  data-copy-state={rowCopyState}
                                  aria-label={`${t('copyTraceId')}: ${traceId}`}
                                  onClick={() => {
                                    void handleCopy(rowKey, traceId);
                                  }}
                                >
                                  {rowCopyState === 'copied' ? (
                                    <CheckIcon size={12} aria-hidden="true" />
                                  ) : rowCopyState === 'failed' ? (
                                    <CircleAlertIcon
                                      size={12}
                                      aria-hidden="true"
                                    />
                                  ) : (
                                    <CopyIcon size={12} aria-hidden="true" />
                                  )}
                                  <span>
                                    {rowCopyState === 'copied'
                                      ? t('copied')
                                      : rowCopyState === 'failed'
                                        ? t('copyFailed')
                                        : t('copyTraceId')}
                                  </span>
                                </button>
                              </>
                            )}
                            {safeUrl && (
                              <a
                                href={safeUrl}
                                target="_blank"
                                rel="noopener noreferrer"
                                className={styles.iconAction}
                              >
                                <ExternalLinkIcon
                                  size={12}
                                  aria-hidden="true"
                                />
                                <span>{t('openTrace')}</span>
                              </a>
                            )}
                          </div>
                        ) : (
                          <span className={styles.mono}>{t('noTraceId')}</span>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
          {copyState && (
            <p role="status" aria-live="polite" className={styles.copyFeedback}>
              {copyState.status === 'copied' ? t('copied') : t('copyFailed')}
            </p>
          )}
        </>
      )}
    </section>
  );
}
