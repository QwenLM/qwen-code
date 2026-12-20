import type { DaemonUserShellStatus } from '@qwen-code/sdk/daemon';

type Translate = (
  key: string,
  vars?: Record<string, string | number>,
) => string;

export function userShellStatusLabel(
  status: DaemonUserShellStatus | undefined,
  exitCode: number | null | undefined,
  t: Translate,
): string | undefined {
  switch (status) {
    case 'running':
      return t('shell.result.running');
    case 'aborted':
      return t('shell.card.aborted');
    case 'timed_out':
      return t('shell.card.timedOut');
    case 'failed':
      return typeof exitCode === 'number'
        ? t('shell.card.exitCode', { code: exitCode })
        : t('shell.card.failed');
    default:
      return typeof exitCode === 'number' && exitCode !== 0
        ? t('shell.card.exitCode', { code: exitCode })
        : undefined;
  }
}
