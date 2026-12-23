/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useEffect, useRef, useState } from 'react';
import type { ContextCompressionControls } from '../../hooks/useContextUsageControls';
import { useIsLargeScreen } from '../../hooks/useIsLargeScreen';
import { useI18n } from '../../i18n';
import { formatContextTokens } from '../../utils/formatTokenCount';
import {
  COMPOSER_COMPRESSION_NARROW_QUERY,
  composerCompressionPercentage,
  isComposerCompressionUsageKnown,
} from './composer-compression-strip-policy';
import styles from './ComposerCompressionStrip.module.css';

const COMPLETED_AUTO_HIDE_MS = 5000;
const NOOP_AUTO_HIDE_MS = 4000;

interface CompressionReading {
  tokenCount: number;
  contextWindow: number;
  sessionId?: string;
}

export interface ComposerCompressionStripProps {
  controls?: ContextCompressionControls;
  tokenCount?: number;
  contextWindow?: number;
  sessionId?: string;
  onCancelCompress?: () => void;
  onOpenContextUsage?: () => void;
  onReturnFocus?: () => void;
}

function resolveAfterReading(
  result: ContextCompressionControls['result'],
  propsReading: CompressionReading | undefined,
  sessionId?: string,
): CompressionReading | undefined {
  if (result?.kind === 'completed') {
    const status = result.usage;
    if (
      status.usage.contextWindowSize > 0 &&
      (!sessionId || status.sessionId === sessionId)
    ) {
      return {
        tokenCount: status.usage.totalTokens,
        contextWindow: status.usage.contextWindowSize,
        sessionId: status.sessionId,
      };
    }
  }
  return propsReading;
}

export function ComposerCompressionStrip({
  controls,
  tokenCount = 0,
  contextWindow = 0,
  sessionId,
  onOpenContextUsage,
  onReturnFocus,
}: ComposerCompressionStripProps) {
  const { t } = useI18n();
  const isNarrow = useIsLargeScreen(COMPOSER_COMPRESSION_NARROW_QUERY);
  const compressing = Boolean(controls?.compressing);
  const result = controls?.result;
  const resultKind = result?.kind;
  const usageKnown = isComposerCompressionUsageKnown({
    tokenCount,
    contextWindow,
  });
  const [dismissedResult, setDismissedResult] =
    useState<ContextCompressionControls['result']>();
  const beforeReadingRef = useRef<CompressionReading | undefined>(undefined);
  const wasCompressingRef = useRef(false);
  const previousSessionRef = useRef(sessionId);

  useEffect(() => {
    if (previousSessionRef.current === sessionId) return;
    previousSessionRef.current = sessionId;
    beforeReadingRef.current = undefined;
    wasCompressingRef.current = false;
    setDismissedResult(undefined);
  }, [sessionId]);

  useEffect(() => {
    const wasCompressing = wasCompressingRef.current;
    wasCompressingRef.current = compressing;
    if (wasCompressing || !compressing) return;
    setDismissedResult(undefined);
    beforeReadingRef.current = usageKnown
      ? { tokenCount, contextWindow, sessionId }
      : undefined;
  }, [compressing, usageKnown, tokenCount, contextWindow, sessionId]);

  const resultDismissed = Boolean(result) && result === dismissedResult;
  useEffect(() => {
    if (!result || result === dismissedResult) return undefined;
    if (
      result.kind !== 'completed' &&
      result.kind !== 'compressed' &&
      result.kind !== 'noop'
    ) {
      return undefined;
    }
    const delay =
      result.kind === 'noop' ? NOOP_AUTO_HIDE_MS : COMPLETED_AUTO_HIDE_MS;
    const timer = window.setTimeout(() => {
      setDismissedResult(result);
    }, delay);
    return () => window.clearTimeout(timer);
  }, [result, dismissedResult]);

  if (!controls || compressing || !result || resultDismissed) return null;

  const isAlert = resultKind === 'failed' || resultKind === 'refreshFailed';
  let text: string;
  if (resultKind === 'completed' || resultKind === 'compressed') {
    const before = beforeReadingRef.current;
    const after = resolveAfterReading(
      result,
      usageKnown ? { tokenCount, contextWindow, sessionId } : undefined,
      sessionId,
    );
    if (before && after) {
      const from = composerCompressionPercentage(
        before.tokenCount,
        before.contextWindow,
      ).toFixed(1);
      const to = composerCompressionPercentage(
        after.tokenCount,
        after.contextWindow,
      ).toFixed(1);
      const released = before.tokenCount - after.tokenCount;
      text =
        released > 0
          ? t(
              isNarrow
                ? 'composerCompression.compactCompletedComparison'
                : 'composerCompression.completedComparison',
              {
                from,
                to,
                released: formatContextTokens(released),
              },
            )
          : t(
              isNarrow
                ? 'composerCompression.compactCompletedComparisonNoRelease'
                : 'composerCompression.completedComparisonNoRelease',
              {
                from,
                to,
              },
            );
    } else {
      text = t(
        isNarrow
          ? 'composerCompression.compactCompletedFallback'
          : 'composerCompression.completedFallback',
      );
    }
  } else if (resultKind === 'noop') {
    text = t(
      isNarrow ? 'composerCompression.compactNoop' : 'composerCompression.noop',
    );
  } else if (resultKind === 'cancelled') {
    text = t(
      isNarrow
        ? 'composerCompression.compactCancelled'
        : 'composerCompression.cancelled',
    );
  } else if (resultKind === 'interrupted') {
    text = t(
      isNarrow
        ? 'composerCompression.compactInterrupted'
        : 'composerCompression.interrupted',
    );
  } else if (resultKind === 'refreshFailed') {
    text = t(
      isNarrow
        ? 'composerCompression.compactRefreshFailed'
        : 'composerCompression.refreshFailed',
    );
  } else {
    text = t(
      isNarrow
        ? 'composerCompression.compactFailed'
        : 'composerCompression.failed',
    );
  }

  return (
    <div
      className={styles.root}
      data-web-shell-composer-compression=""
      data-state="result"
      data-result={resultKind}
      data-compact="true"
      role={isAlert ? 'alert' : 'status'}
    >
      <span className={styles.message}>{text}</span>
      <div className={styles.actions}>
        {resultKind === 'failed' && (
          <button
            type="button"
            className={styles.action}
            disabled={!controls.canCompress}
            onClick={() => {
              void controls.compress();
              onReturnFocus?.();
            }}
          >
            {t('composerCompression.retry')}
          </button>
        )}
        {resultKind === 'refreshFailed' && onOpenContextUsage && (
          <button
            type="button"
            className={styles.action}
            onClick={onOpenContextUsage}
          >
            {t(
              isNarrow
                ? 'composerCompression.view'
                : 'composerCompression.viewDetails',
            )}
          </button>
        )}
        <button
          type="button"
          className={styles.iconButton}
          aria-label={t('composerCompression.dismiss')}
          title={t('composerCompression.dismiss')}
          onClick={() => {
            setDismissedResult(result);
            onReturnFocus?.();
          }}
        >
          <span aria-hidden="true">×</span>
        </button>
      </div>
    </div>
  );
}
