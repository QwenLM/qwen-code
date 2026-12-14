import { useEffect, useRef, useState } from 'react';
import { LoaderCircleIcon } from 'lucide-react';
import type { ContextCompressionControls } from '../hooks/useContextUsageControls';
import { useI18n } from '../i18n';
import { contextCompressionDisabledReasonMessageKey } from './context-compression-ux-messages';
import { Button } from './ui/button';

type FeedbackControls = Pick<
  ContextCompressionControls,
  'compressing' | 'result'
> &
  Partial<
    Pick<
      ContextCompressionControls,
      | 'canCompress'
      | 'disabledReason'
      | 'startedAt'
      | 'canCancel'
      | 'cancelling'
      | 'cancel'
      | 'compress'
    >
  >;

function formatCompactTokens(tokens: number): string {
  const rounded = Math.round(tokens);
  if (rounded >= 1_000_000) {
    const value = Math.round((rounded / 1_000_000) * 10) / 10;
    return `${Number.isInteger(value) ? value.toFixed(0) : value.toFixed(1)}M`;
  }
  if (rounded >= 1_000) {
    const value = Math.round((rounded / 1_000) * 10) / 10;
    return `${Number.isInteger(value) ? value.toFixed(0) : value.toFixed(1)}k`;
  }
  return String(rounded);
}

function formatPercentage(tokens: number, contextWindow: number): string {
  return `${((tokens / contextWindow) * 100).toFixed(1)}%`;
}

function elapsedSeconds(startedAt: number, now: number): number {
  return Math.max(0, Math.floor((now - startedAt) / 1000));
}

export function ContextCompressionFeedback({
  controls,
  className,
  showResult = true,
  id,
}: {
  controls?: FeedbackControls;
  className?: string;
  showResult?: boolean;
  id?: string;
}) {
  const { t } = useI18n();
  const compressing = Boolean(controls?.compressing);
  const result = showResult ? controls?.result : undefined;
  const [elapsed, setElapsed] = useState(0);
  const fallbackStartedAt = useRef<number | undefined>(undefined);

  useEffect(() => {
    if (!compressing) {
      fallbackStartedAt.current = undefined;
      setElapsed(0);
      return;
    }
    const startedAt =
      typeof controls?.startedAt === 'number' &&
      Number.isFinite(controls.startedAt)
        ? controls.startedAt
        : (fallbackStartedAt.current ??= Date.now());
    setElapsed(elapsedSeconds(startedAt, Date.now()));
    const timer = setInterval(() => {
      setElapsed(elapsedSeconds(startedAt, Date.now()));
    }, 1000);
    return () => clearInterval(timer);
  }, [compressing, controls?.startedAt]);

  const disabledReasonKey =
    !compressing && controls && !controls.canCompress && controls.disabledReason
      ? contextCompressionDisabledReasonMessageKey(controls.disabledReason)
      : undefined;

  if (!compressing && !result && !disabledReasonKey) return null;

  let completedText: string | undefined;
  if (result?.kind === 'completed') {
    const beforeTokens = result.beforeTokens;
    const beforeWindow = result.beforeContextWindow;
    const afterTokens = result.afterTokens ?? result.usage.usage.totalTokens;
    const afterWindow =
      result.contextWindow ?? result.usage.usage.contextWindowSize;
    if (
      typeof beforeTokens === 'number' &&
      Number.isFinite(beforeTokens) &&
      Number.isFinite(afterTokens) &&
      beforeTokens > afterTokens
    ) {
      completedText =
        typeof beforeWindow === 'number' &&
        Number.isFinite(beforeWindow) &&
        beforeWindow > 0 &&
        Number.isFinite(afterWindow) &&
        afterWindow > 0 &&
        beforeWindow === afterWindow
          ? t('contextCompressionUx.completedComparison', {
              from: formatPercentage(beforeTokens, beforeWindow),
              to: formatPercentage(afterTokens, afterWindow),
              tokens: formatCompactTokens(beforeTokens - afterTokens),
            })
          : t('contextCompressionUx.completedTokens', {
              from: formatCompactTokens(beforeTokens),
              to: formatCompactTokens(afterTokens),
            });
    } else {
      completedText = t('contextUsage.compressed');
    }
  }

  const resultText = compressing
    ? t('contextCompressionUx.compressingElapsed', { seconds: elapsed })
    : !result
      ? undefined
      : result.kind === 'completed'
        ? completedText
        : result.kind === 'compressed'
          ? t('contextUsage.compressedUnknown')
          : result.kind === 'noop'
            ? t('contextCompression.noop')
            : result.kind === 'cancelled'
              ? t('contextUsage.compressCancelled')
              : result.kind === 'interrupted'
                ? t('contextUsage.compressInterrupted')
                : result.kind === 'refreshFailed'
                  ? t('contextUsage.compressRefreshFailed')
                  : result.kind === 'failed' && result.message
                    ? t('contextCompressionUx.failedWithMessage', {
                        message: result.message,
                      })
                    : t('contextUsage.compressFailed');

  const alert =
    !compressing &&
    (result?.kind === 'failed' || result?.kind === 'refreshFailed');
  const canRetry =
    !compressing &&
    result?.kind === 'failed' &&
    Boolean(controls?.canCompress) &&
    typeof controls?.compress === 'function';

  return (
    <div id={id} className={className} data-context-compression-feedback="">
      {compressing ? (
        <div className="flex items-center gap-1.5">
          <LoaderCircleIcon
            aria-hidden="true"
            className="size-3.5 shrink-0 animate-spin motion-reduce:animate-none"
          />
          <span role="status" className="tabular-nums">
            {resultText}
          </span>
        </div>
      ) : resultText ? (
        <div className="flex flex-wrap items-center gap-2">
          <span
            role={alert ? 'alert' : 'status'}
            className={alert ? 'text-destructive' : undefined}
          >
            {resultText}
          </span>
          {canRetry && (
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="h-6 px-2 text-xs"
              onClick={() => void controls?.compress?.()}
            >
              {t('contextCompressionUx.retry')}
            </Button>
          )}
        </div>
      ) : null}
      {disabledReasonKey && (
        <p data-context-compression-disabled-reason="">
          {t(disabledReasonKey)}
        </p>
      )}
    </div>
  );
}
