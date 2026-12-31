import { CircleXIcon } from 'lucide-react';
import type { ACPToolCall } from '../../../adapters/types';
import styles from './ToolChrome.module.css';
import { useI18n } from '../../../i18n';
export {
  formatToolDisplayName,
  localizeToolDisplayName,
  truncateText,
} from '../toolFormatting';

export function StatusIcon({ status }: { status: string }) {
  const { t } = useI18n();
  switch (status) {
    case 'completed':
    case 'success':
      return null;
    case 'failed':
    case 'error':
    case 'cancelled':
    case 'canceled':
      return (
        <span
          className={`${styles.icon} ${styles.iconError}`}
          role="img"
          aria-label={t('tool.status.failed')}
          title={t('tool.status.failed')}
        >
          <CircleXIcon size={14} strokeWidth={1.25} aria-hidden="true" />
        </span>
      );
    case 'in_progress':
    case 'running':
      return null;
    default:
      return null;
  }
}

export function formatElapsed(start?: number, end?: number): string {
  if (!start) return '';
  return formatVisibleDuration((end || Date.now()) - start);
}

export function formatFinishedElapsed(tool: ACPToolCall): string {
  const { durationMs, startTime, endTime } = tool;
  if (durationMs !== undefined) return formatVisibleDuration(durationMs);
  if (startTime === undefined || endTime === undefined) return '';
  return formatVisibleDuration(endTime - startTime);
}

function formatVisibleDuration(ms: number): string {
  return Number.isFinite(ms) && Math.round(ms / 1000) >= 3
    ? formatDurationMs(ms)
    : '';
}

export function formatDurationMs(ms?: number): string {
  if (!ms) return '';
  const seconds = Math.round(ms / 1000);
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  const remainingSeconds = seconds % 60;
  return `${minutes}m ${remainingSeconds}s`;
}

export function formatLiveElapsed(ms: number): string {
  const seconds = Math.max(1, Math.ceil(ms / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  const remainingSeconds = seconds % 60;
  return remainingSeconds > 0
    ? `${minutes}m ${remainingSeconds}s`
    : `${minutes}m`;
}
