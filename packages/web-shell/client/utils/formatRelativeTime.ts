import type { useI18n } from '../i18n';

type Translate = ReturnType<typeof useI18n>['t'];

export function formatRelativeTime(
  iso: string,
  t: Translate,
  now = Date.now(),
): string {
  return relativeTimeLabels(iso, t, now).full;
}

export function relativeTimeLabels(
  iso: string,
  t: Translate,
  now: number,
): { full: string; short?: string } {
  const timestamp = Date.parse(iso);
  if (!Number.isFinite(timestamp)) return { full: '' };
  const mins = Math.floor((now - timestamp) / 60000);
  if (mins < 1) return { full: t('time.justNow') };
  if (mins < 60)
    return { full: t('time.minutesAgo', { count: mins }), short: `${mins}m` };
  const hours = Math.floor(mins / 60);
  if (hours < 24)
    return { full: t('time.hoursAgo', { count: hours }), short: `${hours}h` };
  const days = Math.floor(hours / 24);
  if (days < 7)
    return { full: t('time.daysAgo', { count: days }), short: `${days}d` };
  return { full: new Date(timestamp).toLocaleDateString() };
}
