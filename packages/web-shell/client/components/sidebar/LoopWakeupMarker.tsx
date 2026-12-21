import { TimerIcon } from 'lucide-react';
import { useSharedNow } from '../../hooks/useSharedNow';
import { useI18n } from '../../i18n';
import { formatClockTime } from '../../utils/formatDateTime';
import styles from './WebShellSidebar.module.css';

export function LoopWakeupMarker({ fireAtMs }: { fireAtMs: number }) {
  const { t } = useI18n();
  // Stay subscribed until the parent drops the wakeup. A render between
  // ticks must not unsubscribe before the tick that retires the marker.
  const now = useSharedNow(true);
  if (fireAtMs <= now) return null;
  const label = t('sidebar.loopWakeup', {
    time: formatClockTime(fireAtMs, now),
  });
  return (
    <span
      className={styles.sessionSourceIcon}
      data-web-shell-loop-wakeup
      title={label}
    >
      <TimerIcon aria-label={label} />
    </span>
  );
}
