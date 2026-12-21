import { useEffect, useRef, useState } from 'react';
import { LoaderCircleIcon } from 'lucide-react';
import type { ContextCompressionControls } from '../hooks/useContextUsageControls';
import { useI18n } from '../i18n';
import { formatContextTokens } from '../utils/formatTokenCount';
import { contextCompressionDisabledReasonMessageKey } from './context-compression-ux-messages';
import { Button } from './ui/button';

function formatPercentage(tokens: number, contextWindow: number): string {
  return `${((tokens / contextWindow) * 100).toFixed(1)}%`;
}

function elapsedSeconds(startedAt: number, now: number): number {
  return Math.max(0, Math.floor((now - startedAt) / 1000));
}

/** Managed context compression can carry a server-allowlisted API error detail. */
export type ContextCompressionFeedbackResult =
  | Exclude<
      NonNullable<ContextCompressionControls['result']>,
      { kind: 'failed' }
    >
  | { kind: 'failed'; message?: string; detail?: string };

export type ContextCompressionFeedbackControls = Pick<
  ContextCompressionControls,
  'compressing'
> &
  Partial<
    Pick<
      ContextCompressionControls,
      'canCompress' | 'disabledReason' | 'startedAt' | 'compress'
    >
  > & {
    result?: ContextCompressionFeedbackResult;
  };

export function ContextCompressionFeedback({
  controls,
  className,
  showResult = true,
  id,
  disabledReasonId,
}: {
  controls?: ContextCompressionFeedbackControls;
  className?: string;
  showResult?: boolean;
  id?: string;
  disabledReasonId?: string;
}) {
  const { t } = useI18n();
  const feedbackRef = useRef<HTMLDivElement>(null);
  const compressing = Boolean(controls?.compressing);
  const result = showResult ? controls?.result : undefined;
  const startedAt =
    typeof controls?.startedAt === 'number' &&
    Number.isFinite(controls.startedAt)
      ? controls.startedAt
      : undefined;
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    if (!compressing || startedAt === undefined) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [compressing, startedAt]);

  const elapsed =
    compressing && startedAt !== undefined
      ? elapsedSeconds(startedAt, now)
      : undefined;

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
              tokens: formatContextTokens(beforeTokens - afterTokens),
            })
          : t('contextCompressionUx.completedTokens', {
              from: formatContextTokens(beforeTokens),
              to: formatContextTokens(afterTokens),
            });
    } else {
      completedText = t('contextUsage.compressed');
    }
  }

  const failureMessage =
    result?.kind === 'failed' ? (result.message ?? result.detail) : undefined;

  const resultText = !result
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
                : failureMessage
                  ? t('contextCompressionUx.failedWithMessage', {
                      message: failureMessage,
                    })
                  : t('contextUsage.compressFailed');

  const statusText = compressing
    ? t('contextCompressionUx.compressing')
    : resultText;
  const hasStatus = compressing || resultText !== undefined;
  const alert =
    !compressing &&
    (result?.kind === 'failed' || result?.kind === 'refreshFailed');
  const canRetry =
    !compressing &&
    result?.kind === 'failed' &&
    Boolean(controls?.canCompress) &&
    typeof controls?.compress === 'function';

  return (
    <div
      ref={feedbackRef}
      id={id}
      tabIndex={-1}
      className={className}
      data-context-compression-feedback=""
    >
      {hasStatus && (
        <div className="flex flex-wrap items-center gap-2">
          <span
            aria-hidden="true"
            className={
              compressing
                ? 'inline-flex size-3.5 shrink-0 items-center justify-center'
                : 'hidden'
            }
          >
            {compressing && (
              <LoaderCircleIcon
                aria-hidden="true"
                className="size-3.5 animate-spin motion-reduce:animate-none"
              />
            )}
          </span>
          <span>
            <span
              role={alert ? 'alert' : 'status'}
              className={alert ? 'text-destructive' : undefined}
            >
              {statusText}
            </span>
            {compressing && elapsed !== undefined && (
              <span aria-hidden="true" className="tabular-nums">
                {' '}
                {t('contextCompressionUx.elapsedSeconds', {
                  seconds: elapsed,
                })}
              </span>
            )}
          </span>
          {canRetry && (
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="h-6 px-2 text-xs"
              onClick={() => {
                feedbackRef.current?.focus();
                void controls?.compress?.();
              }}
            >
              {t('contextCompressionUx.retry')}
            </Button>
          )}
        </div>
      )}
      {disabledReasonKey && (
        <p id={disabledReasonId} data-context-compression-disabled-reason="">
          {t(disabledReasonKey)}
        </p>
      )}
    </div>
  );
}
