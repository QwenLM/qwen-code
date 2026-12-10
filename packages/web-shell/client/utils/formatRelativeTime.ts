import type { useI18n } from '../i18n';

type Translate = ReturnType<typeof useI18n>['t'];

export function formatRelativeTime(iso: string, t: Translate): string {
  const timestamp = Date.parse(iso);
  if (!Number.isFinite(timestamp)) return '';
  const diff = Date.now() - timestamp;
  const mins = Math.floor(diff / 60000);
  if (mins < 1) return t('time.justNow');
  if (mins < 60) return t('time.minutesAgo', { count: mins });
  const hours = Math.floor(mins / 60);
  if (hours < 24) return t('time.hoursAgo', { count: hours });
  const days = Math.floor(hours / 24);
  if (days < 7) return t('time.daysAgo', { count: days });
  // ISO, not toLocaleDateString(): the system locale renders the same day as
  // 10/12/2026 in Italy and 12/10/2026 in the US, so the reader cannot tell
  // which is the day. ISO reads the same everywhere.
  return new Date(timestamp).toISOString().slice(0, 10);
}
