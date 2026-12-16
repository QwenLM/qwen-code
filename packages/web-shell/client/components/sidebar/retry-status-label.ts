import type { DaemonSessionRetryStatus } from '@qwen-code/sdk/daemon';

type Translate = (
  key: string,
  vars?: Record<string, string | number>,
) => string;

function compactRetryReason(
  status: DaemonSessionRetryStatus,
): string | undefined {
  if (status.statusCode !== undefined) return String(status.statusCode);
  const collapsed = status.errorMessage?.replace(/\s+/g, ' ').trim();
  if (!collapsed) return undefined;
  return collapsed.length <= 28 ? collapsed : `${collapsed.slice(0, 27)}…`;
}

export function formatRetryStatusLabel(
  status: DaemonSessionRetryStatus,
  t: Translate,
): string {
  const reason = compactRetryReason(status);
  return t('retryStatus.compact', {
    attempt: Math.max(0, Math.trunc(status.attempt)),
    maxRetries: Math.max(0, Math.trunc(status.maxRetries)),
    ...(reason ? { reason } : {}),
  });
}
