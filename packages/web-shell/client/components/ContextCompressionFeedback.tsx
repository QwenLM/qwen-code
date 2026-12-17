import type { ContextCompressionControls } from '../hooks/useContextUsageControls';
import { useI18n } from '../i18n';

/** Managed context compression can carry a server-allowlisted API error detail. */
export type ContextCompressionFeedbackResult =
  | Exclude<
      NonNullable<ContextCompressionControls['result']>,
      { kind: 'failed' }
    >
  | { kind: 'failed'; detail?: string };

export type ContextCompressionFeedbackControls = {
  compressing: boolean;
  result?: ContextCompressionFeedbackResult;
};

export function ContextCompressionFeedback({
  controls,
  className,
}: {
  controls?: ContextCompressionFeedbackControls;
  className?: string;
}) {
  const { t } = useI18n();
  const result = controls?.result;
  if (!controls?.compressing && !result) return null;
  const detail =
    !controls?.compressing && result?.kind === 'failed'
      ? result.detail
      : undefined;
  return (
    <div
      className={className}
      role={
        result?.kind === 'failed' || result?.kind === 'refreshFailed'
          ? 'alert'
          : 'status'
      }
    >
      {t(
        controls?.compressing
          ? 'contextUsage.compressing'
          : result?.kind === 'completed'
            ? 'contextUsage.compressed'
            : result?.kind === 'compressed'
              ? 'contextUsage.compressedUnknown'
              : result?.kind === 'noop'
                ? 'contextCompression.noop'
                : result?.kind === 'cancelled'
                  ? 'contextUsage.compressCancelled'
                  : result?.kind === 'interrupted'
                    ? 'contextUsage.compressInterrupted'
                    : result?.kind === 'refreshFailed'
                      ? 'contextUsage.compressRefreshFailed'
                      : 'contextUsage.compressFailed',
      )}
      {detail ? ` (${detail})` : ''}
    </div>
  );
}
