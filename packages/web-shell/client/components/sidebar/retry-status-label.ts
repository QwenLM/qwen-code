import type { DaemonSessionRetryStatus } from '@qwen-code/sdk/daemon';

type Translate = (
  key: string,
  vars?: Record<string, string | number>,
) => string;

export function compactRetryReasonText(
  message: string | undefined,
): string | undefined {
  const collapsed = message?.replace(/\s+/g, ' ').trim();
  if (!collapsed) return undefined;
  return collapsed.length <= 28 ? collapsed : `${collapsed.slice(0, 27)}…`;
}

function compactRetryReason(
  status: DaemonSessionRetryStatus,
): string | undefined {
  if (status.statusCode !== undefined) return String(status.statusCode);
  return compactRetryReasonText(status.errorMessage);
}

function clampNonNegativeInt(value: number): number {
  return Number.isFinite(value) ? Math.max(0, Math.trunc(value)) : 0;
}

export function formatRetryStatusLabel(
  status: DaemonSessionRetryStatus,
  t: Translate,
): string {
  const reason = compactRetryReason(status);
  return t('retryStatus.compact', {
    attempt: clampNonNegativeInt(status.attempt),
    maxRetries: clampNonNegativeInt(status.maxRetries),
    ...(reason ? { reason } : {}),
  });
}

export function formatRetryShortLabel(
  status: DaemonSessionRetryStatus,
  t: Translate,
): string {
  const attempt = clampNonNegativeInt(status.attempt);
  const maxRetries = clampNonNegativeInt(status.maxRetries);
  return maxRetries > 0
    ? `${attempt}/${maxRetries}`
    : t('sessionsOverview.status.retrying');
}
